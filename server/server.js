"use strict";

/*
    Lumpia Fart — game server
    Express (static files) + Socket.IO (game + chat) + PostgreSQL (accounts).

    Room players are keyed by their *current* socket id. When a player
    reconnects (refresh, phone lock screen, flaky wifi) their entry is
    migrated to the new socket id, so every game structure stays consistent.
*/

require("dotenv").config({ quiet: true });

const express = require("express");
const http = require("http");
const path = require("path");
const crypto = require("crypto");
const { Server } = require("socket.io");

const { pool, initializeDatabase } = require("./database");
const {
    registerAccount,
    loginAccount,
    accountFromToken,
    createLoginToken,
    deleteLoginToken
} = require("./auth");
const { createChatSystem } = require("./chat");
const { JOBS, TRAITS, TWISTS } = require("./decks");

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

const PORT = process.env.PORT || 3000;

const MAX_ROOMS = 200;
const MAX_PLAYERS_PER_ROOM = 12;
const MIN_PLAYERS = 2;
const MAX_NAME_LEN = 24;
const HAND_SIZE = 6;
const TRAITS_PER_CANDIDATE = 3;
const JOB_CHOICES = 5;
const TWIST_CHOICES = 3;
const MATCH_WIN_SCORE = 5;

const CREATE_JOIN_COOLDOWN_MS = 1200;
const ACTION_COOLDOWN_MS = 200;
const ROOM_IDLE_MS = 45 * 60 * 1000;
const ROOM_LIST_LIMIT = 50;
const RECONNECT_GRACE_MS = 90 * 1000;
const TOMATO_COOLDOWN_MS = 4000;

const VALID_AVATARS = new Set([
    "bossbaby.png",
    "avatar1.png",
    "avatar2.png",
    "avatar3.png",
    "avatar4.png"
]);

// ---------------------------------------------------------------------------
// App / sockets
// ---------------------------------------------------------------------------

const app = express();
const server = http.createServer(app);

const io = new Server(server, {
    // Same-origin by default. Set CORS_ORIGIN if the page is hosted elsewhere.
    cors: process.env.CORS_ORIGIN
        ? { origin: process.env.CORS_ORIGIN.split(","), methods: ["GET", "POST"] }
        : undefined,
    pingInterval: 20000,
    pingTimeout: 25000,
    maxHttpBufferSize: 16 * 1024
});

app.disable("x-powered-by");

app.get("/healthz", (_req, res) => {
    res.json({ ok: true, rooms: rooms.size });
});

app.use(
    express.static(path.join(__dirname, "public"), {
        extensions: ["html"],
        setHeaders(res, filePath) {
            // Code changes should show up right away; images can be cached.
            if (/\.(html|js|css)$/.test(filePath)) {
                res.setHeader("Cache-Control", "no-cache");
            } else {
                res.setHeader("Cache-Control", "public, max-age=86400");
            }
        }
    })
);

/** @type {Map<string, any>} roomCode -> room state */
const rooms = new Map();

/** accountId -> { roomCode, socketId, disconnectTimer } */
const playerSessions = new Map();

const lastActionAt = new Map();
const lastCreateJoinAt = new Map();
const lastTomatoAt = new Map(); // accountId -> time (survives reconnects, so no refresh-spamming)

const chatSystem = createChatSystem({ io, rooms, touchRoom });

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function now() {
    return Date.now();
}

function tooSoon(map, id, cooldown) {
    const t = map.get(id) || 0;
    if (now() - t < cooldown) return true;
    map.set(id, now());
    return false;
}

function touchRoom(R) {
    if (R && typeof R === "object") R.lastActivityAt = now();
}

/** Plain-text name: no control characters, single spaces. The client escapes on render. */
function cleanGameName(value) {
    if (typeof value !== "string") return null;
    const name = value
        .replace(/[\u0000-\u001F\u007F\u200B-\u200F\u202A-\u202E]/g, "")
        .replace(/\s+/g, " ")
        .trim();
    if (!name || Array.from(name).length > MAX_NAME_LEN) return null;
    return name;
}

function cleanAvatar(value) {
    const avatar = String(value || "").trim();
    return VALID_AVATARS.has(avatar) ? avatar : "bossbaby.png";
}

function hashPass(s) {
    return crypto.createHash("sha256").update(String(s)).digest("hex");
}

function safeEqualHex(a, b) {
    const x = Buffer.from(String(a || ""), "hex");
    const y = Buffer.from(String(b || ""), "hex");
    return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y);
}

function shuffle(arr) {
    for (let i = arr.length - 1; i > 0; i--) {
        const j = crypto.randomInt(0, i + 1);
        [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
}

function makeCode() {
    const letters = "ABCDEFGHJKLMNPQRSTUVWXYZ";
    for (let attempt = 0; attempt < 1000; attempt++) {
        let c = "";
        for (let i = 0; i < 4; i++) c += letters[crypto.randomInt(0, letters.length)];
        if (!rooms.has(c)) return c;
    }
    return null;
}

function moveObjectKey(object, oldKey, newKey) {
    if (!object || oldKey === newKey) return;
    if (Object.prototype.hasOwnProperty.call(object, oldKey)) {
        object[newKey] = object[oldKey];
        delete object[oldKey];
    }
}

function replaceId(array, oldId, newId) {
    return Array.isArray(array) ? array.map((id) => (id === oldId ? newId : id)) : array;
}

function playerIds(R) {
    return Object.keys(R.players || {});
}

function connectedIds(R) {
    return playerIds(R).filter((id) => R.players[id]?.connected !== false);
}

function candidateIds(R) {
    return playerIds(R).filter((id) => id !== R.interviewerId);
}

function draw(R, deckName, fresh) {
    if (!Array.isArray(R.deck[deckName]) || R.deck[deckName].length === 0) {
        R.deck[deckName] = shuffle(fresh.slice());
    }
    return R.deck[deckName].pop();
}

// ---------------------------------------------------------------------------
// Emits
// ---------------------------------------------------------------------------

function publicPlayers(R) {
    return Object.fromEntries(
        Object.entries(R.players || {}).map(([id, p]) => [
            id,
            {
                name: p?.name ?? "Player",
                avatar: p?.avatar ?? "bossbaby.png",
                score: p?.score ?? 0,
                connected: p?.connected !== false,
                isHost: id === R.hostId
            }
        ])
    );
}

function emitLobby(code) {
    const R = rooms.get(code);
    if (!R) return;
    io.to(code).emit("lobbyState", {
        room: code,
        isPrivate: !!R.isPrivate,
        hostId: R.hostId,
        phase: R.phase,
        minPlayers: MIN_PLAYERS,
        maxPlayers: MAX_PLAYERS_PER_ROOM,
        matchWinScore: MATCH_WIN_SCORE,
        players: publicPlayers(R)
    });
}

function emitGameState(code, onlyPlayerKey = null) {
    const R = rooms.get(code);
    if (!R || R.phase === "lobby") return;

    const players = R.players || {};
    const submissions = R.submissions || {};
    const revealed = R.revealed || {};
    const twists = R.twistsAssigned || {};

    // Public lineup: only traits that have been revealed on stage.
    const pubSubmissions = Object.fromEntries(
        Object.entries(submissions).map(([pid, s]) => [
            pid,
            {
                id: pid,
                name: players[pid]?.name || "Left the game",
                avatar: players[pid]?.avatar || "bossbaby.png",
                traits: revealed[pid] || [],
                twist: twists[pid] || null,
                winner: !!s.winner
            }
        ])
    );

    const curId = R.currentCandidateId || null;
    const curRevealed = curId ? (revealed[curId] || []).length : 0;
    const curTwist = curId ? twists[curId] || null : null;

    const pub = {
        room: code,
        phase: R.phase,
        round: R.round,
        hostId: R.hostId,
        interviewerId: R.interviewerId,
        interviewerName: players[R.interviewerId]?.name || "—",
        currentJob: R.currentJob,
        submissions: pubSubmissions,
        // Who has locked in traits (names only, never the traits).
        lockedIn: Object.keys(submissions),
        candidates: candidateIds(R),
        players: publicPlayers(R),
        leaderboard: Object.entries(players)
            .map(([id, p]) => ({
                id,
                name: p?.name ?? "Player",
                avatar: p?.avatar ?? "bossbaby.png",
                score: p?.score ?? 0,
                connected: p?.connected !== false
            }))
            .sort((a, b) => b.score - a.score),
        currentCandidateId: curId,
        currentCandidateTwist: curTwist,
        stageIndex: R.stageIndex || 0,
        stageTotal: (R.stageOrder || []).length,
        canAssignTwist: R.phase === "reveal" && !!curId && curRevealed === TRAITS_PER_CANDIDATE && !curTwist,
        canEndTurn: R.phase === "reveal" && !!curId && !!curTwist,
        revealed,
        winnerId: Object.keys(submissions).find((id) => submissions[id].winner) || null,
        matchOver: !!R.matchOver,
        matchWinner: R.matchWinner,
        matchWinScore: MATCH_WIN_SCORE
    };

    const send = (playerKey) => {
        const player = players[playerKey];
        if (!player || player.connected === false) return;
        const isInterviewer = playerKey === R.interviewerId;
        io.to(player.socketId || playerKey).emit("gameState", {
            ...pub,
            myId: playerKey,
            isHost: playerKey === R.hostId,
            isInterviewer,
            jobOptions: isInterviewer && R.phase === "chooseJob" ? R.jobOptions || [] : [],
            twistBank: isInterviewer && R.phase === "reveal" ? R.twistBank || [] : [],
            hand: R.phase === "chooseTraits" && !isInterviewer ? player.hand || [] : [],
            myTraits: submissions[playerKey]?.traits || [],
            submitted: !!submissions[playerKey]
        });
    };

    if (onlyPlayerKey) send(onlyPlayerKey);
    else Object.keys(players).forEach(send);
}

function emitRoom(code) {
    emitLobby(code);
    emitGameState(code);
}

function getRoomList() {
    const list = [];
    for (const [code, R] of rooms.entries()) {
        if (R.isPrivate) continue;
        const hostName = R.players[R.hostId]?.name || null;
        list.push({
            code,
            hostName,
            players: playerIds(R).length,
            maxPlayers: MAX_PLAYERS_PER_ROOM,
            phase: R.phase || "lobby",
            round: R.round || 0,
            createdAt: R.createdAt
        });
    }
    return list.sort((a, b) => b.createdAt - a.createdAt).slice(0, ROOM_LIST_LIMIT);
}

let roomListTimer = null;
function broadcastRoomList() {
    // Coalesce bursts of changes into one broadcast.
    if (roomListTimer) return;
    roomListTimer = setTimeout(() => {
        roomListTimer = null;
        io.emit("roomList", getRoomList());
    }, 150);
}

// ---------------------------------------------------------------------------
// Round flow
// ---------------------------------------------------------------------------

function refillTwistChoices(R) {
    R.twistBank = [];
    let guard = 0;
    while (R.twistBank.length < TWIST_CHOICES && guard++ < 200) {
        const twist = draw(R, "twists", TWISTS);
        if (typeof twist === "string" && !R.twistBank.includes(twist)) R.twistBank.push(twist);
    }
}

/** Start a new round with R.interviewerId already chosen (or chosen here). */
function prepareRound(R) {
    const ids = playerIds(R);
    if (ids.length === 0) return;

    if (!R.interviewerId || !R.players[R.interviewerId]) {
        R.interviewerId = ids[0];
    }

    if (!R.deck) R.deck = {};
    R.phase = "chooseJob";
    R.round = (R.round || 0) + 1;
    R.submissions = {};
    R.twistsAssigned = {};
    R.revealed = {};
    R.currentJob = null;
    R.stageOrder = [];
    R.stageIndex = 0;
    R.currentCandidateId = null;
    R.twistBank = [];

    R.jobOptions = [];
    let guard = 0;
    while (R.jobOptions.length < JOB_CHOICES && guard++ < 200) {
        const job = draw(R, "jobs", JOBS);
        if (!R.jobOptions.includes(job)) R.jobOptions.push(job);
    }

    ids.forEach((id) => {
        const player = R.players[id];
        if (id === R.interviewerId) {
            player.hand = [];
            return;
        }
        const hand = [];
        let g = 0;
        while (hand.length < HAND_SIZE && g++ < 200) {
            const trait = draw(R, "traits", TRAITS);
            if (!hand.includes(trait)) hand.push(trait);
        }
        player.hand = hand;
    });

    touchRoom(R);
}

/** Next interviewer in seat order (join order), wrapping around. */
function nextInterviewerId(R) {
    const ids = playerIds(R);
    if (ids.length === 0) return null;
    const idx = ids.indexOf(R.interviewerId);
    return ids[(idx + 1) % ids.length];
}

function startReveal(R) {
    R.stageOrder = shuffle(Object.keys(R.submissions));
    R.stageIndex = 0;
    R.currentCandidateId = R.stageOrder[0] || null;
    R.revealed = {};
    R.phase = "reveal";
    refillTwistChoices(R);
}

function advanceStage(R) {
    R.stageIndex++;
    if (R.stageIndex >= R.stageOrder.length) {
        R.phase = "judge";
        R.currentCandidateId = null;
        R.twistBank = [];
    } else {
        R.currentCandidateId = R.stageOrder[R.stageIndex];
        refillTwistChoices(R);
    }
}

function backToLobby(code, R, message) {
    R.phase = "lobby";
    R.round = 0;
    R.interviewerId = null;
    R.submissions = {};
    R.twistsAssigned = {};
    R.revealed = {};
    R.stageOrder = [];
    R.stageIndex = 0;
    R.currentCandidateId = null;
    R.currentJob = null;
    R.jobOptions = [];
    R.twistBank = [];
    R.matchOver = false;
    R.matchWinner = null;
    for (const p of Object.values(R.players)) {
        p.hand = [];
        p.score = 0;
    }
    if (message) chatSystem.emitSystemMessage(code, message);
    io.to(code).emit("returnedToLobby", { room: code });
}

/**
 * Bring a room back to a valid state after someone was removed.
 * Handles every phase so a game can never get stuck waiting on a ghost.
 */
function reconcileRoom(code, R, removedId, { wasInterviewer, wasHost, removedName }) {
    const ids = playerIds(R);

    if (wasHost && ids.length) {
        R.hostId = ids.find((id) => R.players[id].connected !== false) || ids[0];
        chatSystem.emitSystemMessage(code, `${R.players[R.hostId].name} is now the host.`);
    }

    if (R.phase === "lobby") return;

    if (ids.length < MIN_PLAYERS) {
        backToLobby(code, R, "Not enough players left, so the party went back to the lobby.");
        return;
    }

    if (R.matchOver) return;

    if (wasInterviewer) {
        // Pass the interviewer role along and restart the round cleanly.
        R.interviewerId = ids[(R._lastInterviewerSeat ?? 0) % ids.length];
        R.round = Math.max(0, (R.round || 1) - 1);
        prepareRound(R);
        chatSystem.emitSystemMessage(
            code,
            `${removedName} was the interviewer, so the round restarted. ${R.players[R.interviewerId].name} is interviewing now.`
        );
        return;
    }

    if (R.phase === "chooseTraits") {
        const cands = candidateIds(R);
        if (cands.length > 0 && cands.every((id) => R.submissions[id])) startReveal(R);
        return;
    }

    if (R.phase === "reveal") {
        const leavingIndex = (R.stageOrder || []).indexOf(removedId);
        R.stageOrder = (R.stageOrder || []).filter((id) => id !== removedId && R.players[id]);
        if (leavingIndex === -1) return;
        if (leavingIndex < R.stageIndex) {
            R.stageIndex--;
        } else if (leavingIndex === R.stageIndex) {
            // The person on stage left: move on to whoever is next.
            if (R.stageIndex >= R.stageOrder.length) {
                R.phase = "judge";
                R.currentCandidateId = null;
                R.twistBank = [];
            } else {
                R.currentCandidateId = R.stageOrder[R.stageIndex];
                refillTwistChoices(R);
            }
        }
        if (R.stageOrder.length === 0) {
            R.phase = "judge";
            R.currentCandidateId = null;
        }
    }

    if (R.phase === "judge" && Object.keys(R.submissions).length === 0) {
        R.interviewerId = nextInterviewerId(R);
        prepareRound(R);
        chatSystem.emitSystemMessage(code, `No candidates left this round. Round ${R.round} is starting.`);
    }
}

/** Remove a player from a room for good (left, kicked by timeout, logged out). */
function removePlayer(code, socketId, { reason = "left" } = {}) {
    const R = rooms.get(code);
    if (!R || !R.players?.[socketId]) return;

    const player = R.players[socketId];
    const name = player.name || "Player";
    const wasInterviewer = R.phase !== "lobby" && socketId === R.interviewerId;
    const wasHost = socketId === R.hostId;
    if (wasInterviewer) R._lastInterviewerSeat = playerIds(R).indexOf(socketId);

    if (player.playerId) {
        const session = playerSessions.get(player.playerId);
        if (session && session.socketId === socketId) {
            if (session.disconnectTimer) clearTimeout(session.disconnectTimer);
            playerSessions.delete(player.playerId);
        }
    }

    delete R.players[socketId];
    delete R.submissions?.[socketId];
    delete R.twistsAssigned?.[socketId];
    delete R.revealed?.[socketId];
    if (R.matchWinner === socketId) R.matchWinner = null;

    const sock = io.sockets.sockets.get(socketId);
    if (sock) sock.leave(code);

    if (playerIds(R).length === 0) {
        chatSystem.deleteRoomChat(code);
        rooms.delete(code);
        broadcastRoomList();
        return;
    }

    chatSystem.emitSystemMessage(
        code,
        reason === "timeout" ? `${name} didn't come back and was removed.` : `${name} left the party.`
    );

    reconcileRoom(code, R, socketId, { wasInterviewer, wasHost, removedName: name });

    touchRoom(R);
    emitRoom(code);
    broadcastRoomList();
}

/** Move a player's room entry from one socket id to another. */
function migratePlayerSocket(R, oldId, newId) {
    if (!R?.players?.[oldId]) return false;
    if (oldId === newId) {
        R.players[newId].connected = true;
        R.players[newId].socketId = newId;
        return true;
    }

    // Rebuild players in the same order so seating (and interviewer rotation) is preserved.
    const rebuilt = {};
    for (const [id, p] of Object.entries(R.players)) {
        if (id === oldId) rebuilt[newId] = { ...p, socketId: newId, connected: true };
        else rebuilt[id] = p;
    }
    R.players = rebuilt;

    moveObjectKey(R.submissions, oldId, newId);
    moveObjectKey(R.twistsAssigned, oldId, newId);
    moveObjectKey(R.revealed, oldId, newId);

    for (const key of ["hostId", "interviewerId", "currentCandidateId", "matchWinner"]) {
        if (R[key] === oldId) R[key] = newId;
    }
    R.stageOrder = replaceId(R.stageOrder, oldId, newId);
    return true;
}

// ---------------------------------------------------------------------------
// Cleanup
// ---------------------------------------------------------------------------

setInterval(() => {
    const t = now();
    let changed = false;
    for (const [code, R] of rooms.entries()) {
        const empty = playerIds(R).length === 0;
        const idle = t - (R.lastActivityAt || R.createdAt) > ROOM_IDLE_MS;
        if (!empty && !idle) continue;

        for (const [sid, player] of Object.entries(R.players || {})) {
            const session = player?.playerId && playerSessions.get(player.playerId);
            if (session?.socketId === sid) {
                if (session.disconnectTimer) clearTimeout(session.disconnectTimer);
                playerSessions.delete(player.playerId);
            }
            const sock = io.sockets.sockets.get(sid);
            if (sock) {
                sock.leave(code);
                sock.emit("roomClosed", { message: "This party closed after being idle for a while." });
            }
        }
        chatSystem.deleteRoomChat(code);
        rooms.delete(code);
        changed = true;
    }
    for (const [k, t2] of lastTomatoAt) if (t - t2 > 60 * 1000) lastTomatoAt.delete(k);
    if (changed) broadcastRoomList();
}, 60 * 1000);

setInterval(async () => {
    try {
        await pool.query("DELETE FROM login_tokens WHERE expires_at <= EXTRACT(EPOCH FROM NOW()) * 1000");
    } catch (err) {
        console.error("Failed cleaning expired login tokens:", err.message);
    }
}, 60 * 60 * 1000);

// ---------------------------------------------------------------------------
// Socket handlers
// ---------------------------------------------------------------------------

io.on("connection", (socket) => {
    socket.data.accountId = null;
    socket.data.accountUsername = null;
    socket.data.authenticated = false;

    /**
     * Register a handler that can never crash the process.
     * A thrown error in a raw Socket.IO handler takes the whole server down.
     */
    function on(event, handler) {
        socket.on(event, async (...args) => {
            try {
                await handler(...args);
            } catch (error) {
                console.error(`Error handling "${event}":`, error);
                socket.emit("gameError", "Something went wrong. Please try again.");
            }
        });
    }

    chatSystem.registerSocket(socket, on);

    function obj(payload) {
        return payload && typeof payload === "object" ? payload : {};
    }

    function getMyRoom() {
        for (const r of socket.rooms) if (rooms.has(r)) return r;
        return null;
    }

    function myRoomState() {
        const code = getMyRoom();
        const R = code ? rooms.get(code) : null;
        if (!R || !R.players[socket.id]) return { code: null, R: null };
        return { code, R };
    }

    function leaveAnyRoom() {
        const code = getMyRoom();
        if (code) removePlayer(code, socket.id, { reason: "left" });
        for (const r of [...socket.rooms]) if (rooms.has(r)) socket.leave(r);
    }

    async function attachAccount(account, token) {
        socket.data.accountId = account.id;
        socket.data.accountUsername = account.username;
        socket.data.authenticated = true;

        socket.emit("accountAuthenticated", {
            username: account.username,
            accountId: account.id,
            token
        });

        const session = playerSessions.get(account.id);
        if (!session) return;

        const R = rooms.get(session.roomCode);
        if (!R || !R.players?.[session.socketId]) {
            if (session.disconnectTimer) clearTimeout(session.disconnectTimer);
            playerSessions.delete(account.id);
            return;
        }

        if (session.disconnectTimer) {
            clearTimeout(session.disconnectTimer);
            session.disconnectTimer = null;
        }

        const oldSocketId = session.socketId;
        const wasOffline = R.players[oldSocketId].connected === false;

        // Same account open in another tab: that tab gets bumped out of the room.
        if (oldSocketId !== socket.id) {
            const oldSocket = io.sockets.sockets.get(oldSocketId);
            if (oldSocket) {
                oldSocket.leave(session.roomCode);
                oldSocket.emit("sessionReplaced");
            }
        }

        migratePlayerSocket(R, oldSocketId, socket.id);
        session.socketId = socket.id;
        socket.join(session.roomCode);
        touchRoom(R);

        socket.emit("reconnectedToRoom", {
            room: session.roomCode,
            isHost: R.hostId === socket.id,
            phase: R.phase,
            name: R.players[socket.id].name,
            avatar: R.players[socket.id].avatar
        });

        if (wasOffline) chatSystem.emitSystemMessage(session.roomCode, `${R.players[socket.id].name} is back!`);

        emitRoom(session.roomCode);
        broadcastRoomList();
    }

    // ----- accounts -----

    on("registerAccount", async (payload) => {
        const { username, password } = obj(payload);
        if (tooSoon(lastActionAt, "auth:" + socket.id, 800)) {
            socket.emit("accountError", "Please wait a moment and try again.");
            return;
        }
        try {
            const account = await registerAccount(username, password);
            const token = await createLoginToken(account.id);
            await attachAccount(account, token);
        } catch (error) {
            socket.emit("accountError", error.publicMessage || error.message || "Could not create account.");
        }
    });

    on("loginAccount", async (payload) => {
        const { username, password } = obj(payload);
        if (tooSoon(lastActionAt, "auth:" + socket.id, 800)) {
            socket.emit("accountError", "Please wait a moment and try again.");
            return;
        }
        try {
            const account = await loginAccount(username, password);
            const token = await createLoginToken(account.id);
            await attachAccount(account, token);
        } catch (error) {
            socket.emit("accountError", error.publicMessage || error.message || "Could not log in.");
        }
    });

    on("authenticateToken", async (payload) => {
        const { token } = obj(payload);
        let account = null;
        try {
            account = await accountFromToken(token);
        } catch (error) {
            console.error("Token authentication error:", error.message);
        }
        if (!account) {
            socket.emit("accountTokenInvalid");
            return;
        }
        await attachAccount(account, token);
    });

    on("logoutAccount", async (payload) => {
        const { token } = obj(payload);
        leaveAnyRoom();
        try {
            if (typeof token === "string") await deleteLoginToken(token);
        } catch (error) {
            console.error("Logout error:", error.message);
        }
        socket.data.accountId = null;
        socket.data.accountUsername = null;
        socket.data.authenticated = false;
        socket.emit("accountLoggedOut");
    });

    // ----- rooms -----

    socket.emit("roomList", getRoomList());

    function prepareEntry(payload, errorEvent) {
        if (!socket.data.authenticated || !socket.data.accountId) {
            socket.emit(errorEvent, "Log in first.");
            return null;
        }
        const displayName = cleanGameName(payload.displayName);
        if (!displayName) {
            socket.emit(errorEvent, `Pick a game name (1–${MAX_NAME_LEN} characters).`);
            return null;
        }
        const existing = playerSessions.get(socket.data.accountId);
        if (existing) {
            const existingRoom = rooms.get(existing.roomCode);
            if (existingRoom?.players?.[existing.socketId]) {
                if (existing.socketId === socket.id) {
                    socket.emit(errorEvent, "You're already in a party. Leave it first.");
                    return null;
                }
                // A stale entry from another tab/device: take it over cleanly.
                removePlayer(existing.roomCode, existing.socketId, { reason: "left" });
            }
            playerSessions.delete(socket.data.accountId);
        }
        if (tooSoon(lastCreateJoinAt, socket.id, CREATE_JOIN_COOLDOWN_MS)) {
            socket.emit(errorEvent, "Slow down a sec and try again.");
            return null;
        }
        return { displayName, avatar: cleanAvatar(payload.avatar) };
    }

    function addPlayer(code, R, { displayName, avatar }) {
        R.players[socket.id] = {
            name: displayName,
            avatar,
            hand: [],
            score: 0,
            socketId: socket.id,
            connected: true,
            playerId: socket.data.accountId
        };
        socket.join(code);
        playerSessions.set(socket.data.accountId, {
            roomCode: code,
            socketId: socket.id,
            disconnectTimer: null
        });
        touchRoom(R);
    }

    on("createRoom", (payload) => {
        payload = obj(payload);
        const entry = prepareEntry(payload, "createError");
        if (!entry) return;

        if (rooms.size >= MAX_ROOMS) {
            socket.emit("createError", "The server is full right now. Try again in a bit.");
            return;
        }

        const isPrivate = !!payload.isPrivate;
        const passRaw = String(payload.passcode ?? "").trim().slice(0, 32);
        if (isPrivate && passRaw.length < 2) {
            socket.emit("createError", "Private parties need a passcode (at least 2 characters).");
            return;
        }

        leaveAnyRoom();
        const code = makeCode();
        if (!code) {
            socket.emit("createError", "Couldn't make a room code. Try again.");
            return;
        }

        const R = {
            hostId: socket.id,
            players: {},
            isPrivate,
            passHash: isPrivate ? hashPass(passRaw.toUpperCase()) : null,
            createdAt: now(),
            lastActivityAt: now(),
            chatMessages: [],
            phase: "lobby",
            round: 0,
            interviewerId: null,
            submissions: {},
            twistsAssigned: {},
            revealed: {},
            jobOptions: [],
            twistBank: [],
            currentJob: null,
            deck: {},
            stageOrder: [],
            stageIndex: 0,
            currentCandidateId: null,
            matchOver: false,
            matchWinner: null
        };
        rooms.set(code, R);
        addPlayer(code, R, entry);

        socket.emit("roomCreated", { room: code, isPrivate });
        chatSystem.emitSystemMessage(code, `${entry.displayName} started the party.`);
        emitLobby(code);
        broadcastRoomList();
    });

    on("joinRoom", (payload) => {
        payload = obj(payload);
        const code = String(payload.room ?? "").trim().toUpperCase();
        if (!/^[A-Z]{4}$/.test(code)) {
            socket.emit("joinError", "Room codes are exactly 4 letters.");
            return;
        }
        const R = rooms.get(code);
        if (!R) {
            socket.emit("joinError", `No party with code ${code}. Double-check it?`);
            return;
        }
        if (R.isPrivate) {
            const pass = String(payload.passcode ?? "").trim().toUpperCase();
            if (!safeEqualHex(hashPass(pass), R.passHash)) {
                socket.emit("joinError", pass ? "Wrong passcode." : "That party is private — enter its passcode.", {
                    needsPasscode: true
                });
                return;
            }
        }
        if (R.phase !== "lobby") {
            socket.emit("joinError", "That game already started. Wait for the next one or start your own.");
            return;
        }
        if (playerIds(R).length >= MAX_PLAYERS_PER_ROOM) {
            socket.emit("joinError", "That party is full.");
            return;
        }

        const entry = prepareEntry(payload, "joinError");
        if (!entry) return;

        // prepareEntry may have removed a stale session; the room could be gone or full now.
        if (!rooms.has(code)) {
            socket.emit("joinError", "That party just closed.");
            return;
        }

        leaveAnyRoom();
        addPlayer(code, R, entry);

        socket.emit("joined", { room: code, isHost: socket.id === R.hostId, isPrivate: !!R.isPrivate });
        chatSystem.emitSystemMessage(code, `${entry.displayName} joined the party.`);
        emitLobby(code);
        broadcastRoomList();
    });

    on("listRooms", () => {
        if (tooSoon(lastActionAt, "list:" + socket.id, 1000)) return;
        socket.emit("roomList", getRoomList());
    });

    on("updateProfile", (payload) => {
        // Change name/avatar while waiting in the lobby.
        payload = obj(payload);
        const { code, R } = myRoomState();
        if (!R || R.phase !== "lobby") return;
        const player = R.players[socket.id];
        const name = cleanGameName(payload.displayName);
        if (name) player.name = name;
        if (payload.avatar) player.avatar = cleanAvatar(payload.avatar);
        touchRoom(R);
        emitLobby(code);
    });

    on("startGame", () => {
        if (tooSoon(lastActionAt, socket.id, ACTION_COOLDOWN_MS)) return;
        const { code, R } = myRoomState();
        if (!R) return;
        if (R.hostId !== socket.id) {
            socket.emit("gameError", "Only the host can start the game.");
            return;
        }
        if (R.phase !== "lobby") return;
        if (connectedIds(R).length < MIN_PLAYERS) {
            socket.emit("gameError", `You need at least ${MIN_PLAYERS} players online to start.`);
            return;
        }

        for (const p of Object.values(R.players)) p.score = 0;
        R.matchOver = false;
        R.matchWinner = null;
        R.round = 0;
        R.deck = {};
        R.interviewerId = playerIds(R)[0];
        prepareRound(R);

        chatSystem.emitAnnouncement(code, `Game on! Round 1 — ${R.players[R.interviewerId].name} is the interviewer.`);
        emitRoom(code);
        broadcastRoomList();
    });

    on("pickJob", (job) => {
        if (tooSoon(lastActionAt, socket.id, ACTION_COOLDOWN_MS)) return;
        const { code, R } = myRoomState();
        if (!R || socket.id !== R.interviewerId || R.phase !== "chooseJob") return;
        if (typeof job !== "string" || !R.jobOptions.includes(job)) return;

        R.currentJob = job;
        R.jobOptions = [];
        R.phase = "chooseTraits";
        touchRoom(R);
        chatSystem.emitSystemMessage(code, `Now hiring: ${job}`);
        emitGameState(code);
    });

    on("submitTraits", (picks) => {
        if (tooSoon(lastActionAt, socket.id, ACTION_COOLDOWN_MS)) return;
        const { code, R } = myRoomState();
        if (!R || R.phase !== "chooseTraits") return;
        if (socket.id === R.interviewerId) return;
        if (R.submissions[socket.id]) {
            socket.emit("gameError", "You already locked in your traits.");
            return;
        }
        if (!Array.isArray(picks) || picks.length !== TRAITS_PER_CANDIDATE) return;
        if (!picks.every((t) => typeof t === "string")) return;
        if (new Set(picks).size !== TRAITS_PER_CANDIDATE) return;

        const player = R.players[socket.id];
        const hand = player.hand || [];
        if (!picks.every((t) => hand.includes(t))) return;

        player.hand = hand.filter((c) => !picks.includes(c));
        R.submissions[socket.id] = { traits: picks.slice(), winner: false };

        const cands = candidateIds(R);
        if (cands.length > 0 && cands.every((id) => R.submissions[id])) {
            startReveal(R);
            chatSystem.emitSystemMessage(code, "Everyone's locked in. Interviews are starting!");
        }
        touchRoom(R);
        emitGameState(code);
    });

    on("revealTrait", (trait) => {
        if (tooSoon(lastActionAt, socket.id, ACTION_COOLDOWN_MS)) return;
        const { code, R } = myRoomState();
        if (!R || R.phase !== "reveal" || socket.id !== R.currentCandidateId) return;
        const sub = R.submissions[socket.id];
        if (!sub || typeof trait !== "string" || !sub.traits.includes(trait)) return;

        const already = R.revealed[socket.id] || (R.revealed[socket.id] = []);
        if (already.includes(trait) || already.length >= TRAITS_PER_CANDIDATE) return;
        already.push(trait);
        touchRoom(R);
        emitGameState(code);
    });

    on("assignTwist", (payload) => {
        if (tooSoon(lastActionAt, socket.id, ACTION_COOLDOWN_MS)) return;
        const { targetId, twist } = obj(payload);
        const { code, R } = myRoomState();
        if (!R) return;
        if (socket.id !== R.interviewerId) return socket.emit("gameError", "Only the interviewer can add a twist.");
        if (R.phase !== "reveal") return;
        if (targetId !== R.currentCandidateId || !R.submissions[targetId]) {
            return socket.emit("gameError", "That candidate isn't on stage anymore.");
        }
        if (typeof twist !== "string" || !R.twistBank.includes(twist)) {
            return socket.emit("gameError", "Pick one of the twist cards.");
        }
        if ((R.revealed[targetId] || []).length !== TRAITS_PER_CANDIDATE) {
            return socket.emit("gameError", "Wait until all 3 traits are revealed.");
        }
        if (R.twistsAssigned[targetId]) return;

        R.twistsAssigned[targetId] = twist;
        R.twistBank = [];
        touchRoom(R);
        emitGameState(code);
    });

    on("endTurn", () => {
        if (tooSoon(lastActionAt, socket.id, ACTION_COOLDOWN_MS)) return;
        const { code, R } = myRoomState();
        if (!R || R.phase !== "reveal" || socket.id !== R.interviewerId) return;
        const pid = R.currentCandidateId;
        if (!pid || !R.twistsAssigned[pid]) {
            socket.emit("gameError", "Add a twist before moving on.");
            return;
        }
        advanceStage(R);
        if (R.phase === "judge") {
            chatSystem.emitSystemMessage(code, "Interviews are done. Time to hire someone!");
        }
        touchRoom(R);
        emitGameState(code);
    });

    on("selectWinner", (winnerId) => {
        if (tooSoon(lastActionAt, socket.id, ACTION_COOLDOWN_MS)) return;
        const { code, R } = myRoomState();
        if (!R || socket.id !== R.interviewerId || R.phase !== "judge") return;
        if (typeof winnerId !== "string" || !R.submissions[winnerId]) return;
        if (Object.values(R.submissions).some((s) => s.winner)) return;

        R.submissions[winnerId].winner = true;
        const winner = R.players[winnerId];
        if (winner) {
            winner.score++;
            if (winner.score >= MATCH_WIN_SCORE) {
                R.matchOver = true;
                R.matchWinner = winnerId;
            }
        }
        touchRoom(R);
        emitRoom(code);
        chatSystem.emitAnnouncement(
            code,
            R.matchOver
                ? `${winner?.name || "Someone"} got hired for the ${MATCH_WIN_SCORE}th time and wins the match! 🏆`
                : `${winner?.name || "Someone"} got hired as ${R.currentJob}!`
        );
    });

    on("nextRound", () => {
        if (tooSoon(lastActionAt, socket.id, ACTION_COOLDOWN_MS)) return;
        const { code, R } = myRoomState();
        if (!R || socket.id !== R.interviewerId || R.phase !== "judge" || R.matchOver) return;
        if (!Object.values(R.submissions).some((s) => s.winner)) {
            socket.emit("gameError", "Hire someone before starting the next round.");
            return;
        }
        if (playerIds(R).length < MIN_PLAYERS) {
            backToLobby(code, R, "Not enough players to keep going.");
            emitRoom(code);
            return;
        }
        R.interviewerId = nextInterviewerId(R);
        prepareRound(R);
        chatSystem.emitSystemMessage(code, `Round ${R.round} — ${R.players[R.interviewerId].name} is the interviewer.`);
        emitGameState(code);
        broadcastRoomList();
    });

    on("restartMatch", () => {
        if (tooSoon(lastActionAt, socket.id, ACTION_COOLDOWN_MS)) return;
        const { code, R } = myRoomState();
        if (!R || socket.id !== R.hostId || !R.matchOver) return;
        if (playerIds(R).length < MIN_PLAYERS) {
            backToLobby(code, R, "Not enough players for another match.");
            emitRoom(code);
            return;
        }
        for (const p of Object.values(R.players)) p.score = 0;
        R.matchOver = false;
        R.matchWinner = null;
        R.round = 0;
        R.interviewerId = nextInterviewerId(R);
        prepareRound(R);
        chatSystem.emitAnnouncement(code, `New match! ${R.players[R.interviewerId].name} interviews first.`);
        emitRoom(code);
        broadcastRoomList();
    });

    on("returnToLobby", () => {
        if (tooSoon(lastActionAt, socket.id, ACTION_COOLDOWN_MS)) return;
        const { code, R } = myRoomState();
        if (!R || socket.id !== R.hostId || R.phase === "lobby") return;
        backToLobby(code, R, `${R.players[socket.id].name} (host) took everyone back to the lobby.`);
        touchRoom(R);
        emitLobby(code);
        broadcastRoomList();
    });

    // Spectators can throw tomatoes at whoever is on stage during interviews.
    on("throwTomato", (payload) => {
        const { x, y } = obj(payload);
        const { code, R } = myRoomState();
        if (!R || R.phase !== "reveal" || !R.currentCandidateId) return;
        if (socket.id === R.currentCandidateId) return; // can't pelt yourself

        const key = socket.data.accountId || socket.id;
        const last = lastTomatoAt.get(key) || 0;
        const wait = TOMATO_COOLDOWN_MS - (now() - last);
        if (wait > 0) {
            socket.emit("tomatoCooldown", { ms: wait });
            return;
        }
        lastTomatoAt.set(key, now());

        // Where it lands on the résumé, as 0–1 fractions so it works on every screen size.
        const clamp = (v) => (Number.isFinite(v) ? Math.min(0.95, Math.max(0.05, v)) : 0.2 + Math.random() * 0.6);
        io.to(code).emit("tomatoThrown", {
            id: crypto.randomUUID(),

            targetId: R.currentCandidateId,
            x: clamp(Number(x)),
            y: clamp(Number(y)),
            spin: crypto.randomInt(-40, 41),
            cooldownMs: TOMATO_COOLDOWN_MS
        });
        touchRoom(R);
    });

    on("leaveRoom", () => {
        leaveAnyRoom();
        socket.emit("leftRoom");
    });

    socket.on("disconnect", () => {
        try {
            lastActionAt.delete(socket.id);
            lastActionAt.delete("list:" + socket.id);
            lastCreateJoinAt.delete(socket.id); lastActionAt.delete("auth:" + socket.id);

            const accountId = socket.data.accountId;
            if (!accountId) return;
            const session = playerSessions.get(accountId);
            if (!session || session.socketId !== socket.id) return;

            const code = session.roomCode;
            const R = rooms.get(code);
            const player = R?.players?.[socket.id];
            if (!R || !player) {
                playerSessions.delete(accountId);
                return;
            }

            player.connected = false;
            chatSystem.emitSystemMessage(code, `${player.name} lost connection. Holding their seat for 90 seconds…`);
            emitRoom(code);

            if (session.disconnectTimer) clearTimeout(session.disconnectTimer);
            const sid = socket.id;
            session.disconnectTimer = setTimeout(() => {
                try {
                    const latest = playerSessions.get(accountId);
                    if (!latest || latest.socketId !== sid) return;
                    removePlayer(code, sid, { reason: "timeout" });
                    playerSessions.delete(accountId);
                } catch (error) {
                    console.error("Reconnect timeout error:", error);
                }
            }, RECONNECT_GRACE_MS);
        } catch (error) {
            console.error("Disconnect handler error:", error);
        }
    });
});

// ---------------------------------------------------------------------------
// Startup
// ---------------------------------------------------------------------------

process.on("unhandledRejection", (reason) => {
    console.error("Unhandled promise rejection:", reason);
});

process.on("uncaughtException", (error) => {
    console.error("Uncaught exception (server kept running):", error);
});

async function startServer() {
    try {
        await initializeDatabase();
        await pool.query("DELETE FROM login_tokens WHERE expires_at <= EXTRACT(EPOCH FROM NOW()) * 1000");
        server.listen(PORT, () => {
            console.log(`Lumpia Fart server running on port ${PORT}`);
        });
    } catch (error) {
        console.error("Server startup failed:", error);
        process.exit(1);
    }
}

startServer();
