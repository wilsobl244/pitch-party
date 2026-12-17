/*
    Lumpia Fart — client
    Screens: loading → auth → home → room (lobby / game).
    chat-ui.js plugs into window.LF for the party chat.
*/
(() => {
    "use strict";

    // -----------------------------------------------------------------------
    // Setup
    // -----------------------------------------------------------------------

    const socket = io({ autoConnect: false });

    const AVATARS = ["bossbaby.png", "avatar1.png", "avatar2.png", "avatar3.png", "avatar4.png"];
    const TOKEN_KEY = "pitchPartyAccountToken";
    const PROFILE_KEY = "lumpiaProfile";
    const MAX_NAME = 24;

    const state = {
        account: null, // { username, accountId, token }
        screen: "loading",
        room: null, // { code, isPrivate }
        lobby: null, // last lobbyState
        game: null, // last gameState
        profile: { name: "", avatar: AVATARS[0] },
        rooms: [],
        connected: false,
        ui: {
            selectedTraits: [],
            selectedTwist: null,
            pendingAction: null,
            stage: { id: null, revealed: 0, twist: null },
            renderKeys: {},
            celebrated: null,
            matchShownFor: null
        },
        restoreTimer: null,
        authMode: "login"
    };

    const $ = (id) => document.getElementById(id);

    /** Tiny DOM builder: h("div", { class: "x", onclick }, "text", child) */
    function h(tag, props, ...children) {
        const node = document.createElement(tag);
        if (props) {
            for (const [key, value] of Object.entries(props)) {
                if (value == null || value === false) continue;
                if (key === "class") node.className = value;
                else if (key === "dataset") Object.assign(node.dataset, value);
                else if (key.startsWith("on") && typeof value === "function") node.addEventListener(key.slice(2), value);
                else if (key === "text") node.textContent = value;
                else if (value === true) node.setAttribute(key, "");
                else node.setAttribute(key, value);
            }
        }
        for (const child of children.flat()) {
            if (child == null || child === false) continue;
            node.append(child instanceof Node ? child : document.createTextNode(String(child)));
        }
        return node;
    }

    /** replaceChildren that skips null/false (otherwise they render as the text "null"). */
    function setChildren(node, ...children) {
        node.replaceChildren(...children.flat().filter((c) => c != null && c !== false));
    }

    function avatarSrc(file) {
        return "/images/avatars/" + (AVATARS.includes(file) ? file : AVATARS[0]);
    }

    function avatarImg(file, alt = "", cls) {
        return h("img", { src: avatarSrc(file), alt, class: cls, loading: "lazy", decoding: "async" });
    }

    function store(key, value) {
        try {
            if (value == null) localStorage.removeItem(key);
            else localStorage.setItem(key, typeof value === "string" ? value : JSON.stringify(value));
        } catch {
            /* private mode etc. */
        }
    }

    function load(key) {
        try {
            return localStorage.getItem(key);
        } catch {
            return null;
        }
    }

    // Simple event bus for chat-ui.js
    const bus = new EventTarget();
    function emitLocal(name, detail) {
        bus.dispatchEvent(new CustomEvent(name, { detail }));
    }

    // -----------------------------------------------------------------------
    // Toasts, modals, confetti
    // -----------------------------------------------------------------------

    function toast(message, type = "info", ms = 3600) {
        if (!message) return;
        const box = $("toasts");
        // Avoid stacking the same message.
        for (const t of box.children) if (t.textContent === message) t.remove();
        const node = h("div", { class: `toast ${type}`, role: type === "error" ? "alert" : "status" }, message);
        box.append(node);
        while (box.children.length > 3) box.firstElementChild.remove();
        setTimeout(() => {
            node.classList.add("out");
            setTimeout(() => node.remove(), 220);
        }, ms);
    }

    let modalResolve = null;
    let modalReturnFocus = null;

    function openModal({ title, body, actions }) {
        closeModal(null);
        modalReturnFocus = document.activeElement;
        $("modalTitle").textContent = title;
        const bodyEl = $("modalBody");
        bodyEl.replaceChildren(typeof body === "string" ? h("p", null, body) : body);
        const actionsEl = $("modalActions");
        actionsEl.replaceChildren();
        return new Promise((resolve) => {
            modalResolve = resolve;
            actions.forEach((a, i) => {
                const btn = h(
                    "button",
                    { class: `btn ${a.class || "btn-ghost"}`, type: "button", onclick: () => closeModal(a.value) },
                    a.label
                );
                actionsEl.append(btn);
                if (a.autofocus || (i === actions.length - 1 && !actions.some((x) => x.autofocus))) {
                    setTimeout(() => btn.focus(), 30);
                }
            });
            $("modalOverlay").hidden = false;
        });
    }

    function closeModal(value) {
        if ($("modalOverlay").hidden) return;
        $("modalOverlay").hidden = true;
        const resolve = modalResolve;
        modalResolve = null;
        if (resolve) resolve(value);
        if (modalReturnFocus && document.contains(modalReturnFocus)) modalReturnFocus.focus?.();
    }

    $("modalOverlay").addEventListener("click", (e) => {
        if (e.target === $("modalOverlay")) closeModal(null);
    });

    function confirmDialog(title, text, okLabel = "Yes", okClass = "btn-primary") {
        return openModal({
            title,
            body: text,
            actions: [
                { label: "Cancel", value: false, class: "btn-ghost" },
                { label: okLabel, value: true, class: okClass, autofocus: true }
            ]
        });
    }

    function showHowToPlay() {
        openModal({
            title: "How to play",
            body: $("howToPlayTemplate").content.cloneNode(true),
            actions: [{ label: "Got it!", value: true, class: "btn-primary" }]
        });
    }

    // Confetti
    const confettiCanvas = $("confetti");
    const cctx = confettiCanvas.getContext("2d");
    let confettiBits = [];
    let confettiRaf = null;
    const CONFETTI_COLORS = ["#f28a20", "#ffc84a", "#2f7fe0", "#39b54a", "#ff6fae", "#ffffff"];

    function sizeConfetti() {
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        confettiCanvas.width = innerWidth * dpr;
        confettiCanvas.height = innerHeight * dpr;
        cctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }

    function confetti(amount = 90) {
        if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
        sizeConfetti();
        for (let i = 0; i < amount; i++) {
            const fromLeft = i % 2 === 0;
            confettiBits.push({
                x: fromLeft ? -10 : innerWidth + 10,
                y: innerHeight * (0.35 + Math.random() * 0.3),
                vx: (fromLeft ? 1 : -1) * (4 + Math.random() * 7),
                vy: -(6 + Math.random() * 9),
                w: 6 + Math.random() * 6,
                h: 8 + Math.random() * 8,
                r: Math.random() * Math.PI,
                vr: (Math.random() - 0.5) * 0.35,
                c: CONFETTI_COLORS[i % CONFETTI_COLORS.length],
                life: 160 + Math.random() * 60
            });
        }
        if (!confettiRaf) confettiTick();
    }

    function confettiTick() {
        cctx.clearRect(0, 0, innerWidth, innerHeight);
        confettiBits = confettiBits.filter((b) => b.life > 0 && b.y < innerHeight + 40);
        for (const b of confettiBits) {
            b.life--;
            b.vx *= 0.985;
            b.vy += 0.22;
            b.x += b.vx;
            b.y += b.vy;
            b.r += b.vr;
            cctx.save();
            cctx.translate(b.x, b.y);
            cctx.rotate(b.r);
            cctx.fillStyle = b.c;
            cctx.strokeStyle = "#1d2a4a";
            cctx.lineWidth = 1.2;
            cctx.fillRect(-b.w / 2, -b.h / 2, b.w, b.h * Math.abs(Math.cos(b.r * 2)));
            cctx.restore();
        }
        if (confettiBits.length) confettiRaf = requestAnimationFrame(confettiTick);
        else {
            confettiRaf = null;
            cctx.clearRect(0, 0, innerWidth, innerHeight);
        }
    }

    window.addEventListener("resize", () => {
        if (confettiRaf) sizeConfetti();
    });

    // -----------------------------------------------------------------------
    // Screens
    // -----------------------------------------------------------------------

    const SCREENS = { loading: "screenLoading", auth: "screenAuth", home: "screenHome", room: "screenRoom" };

    function setScreen(name) {
        const changed = state.screen !== name;
        state.screen = name;
        document.body.dataset.screen = name;
        for (const [key, id] of Object.entries(SCREENS)) $(id).hidden = key !== name;
        $("topbarRoom").hidden = name !== "room";
        $("accountMenu").hidden = !state.account || name === "auth";
        if (name !== "room") {
            document.body.classList.remove("in-game");
            $("matchOverlay").hidden = true;
        }
        if (changed) window.scrollTo({ top: 0 });
    }

    function setUrlRoom(code) {
        const url = new URL(location.href);
        if (code) url.searchParams.set("room", code);
        else url.searchParams.delete("room");
        history.replaceState(null, "", url.pathname + url.search);
    }

    function inviteLink() {
        return `${location.origin}/?room=${state.room?.code || ""}`;
    }

    async function copyText(text, label = "Copied!") {
        try {
            await navigator.clipboard.writeText(text);
            toast(label, "success", 1800);
        } catch {
            const ta = h("textarea", { style: "position:fixed;opacity:0" }, text);
            document.body.append(ta);
            ta.select();
            try {
                document.execCommand("copy");
                toast(label, "success", 1800);
            } catch {
                toast(text, "info", 6000);
            }
            ta.remove();
        }
    }

    // -----------------------------------------------------------------------
    // Connection status
    // -----------------------------------------------------------------------

    function setConn(stateName) {
        const el = $("connStatus");
        el.dataset.state = stateName;
        el.querySelector(".conn-text").textContent =
            stateName === "online" ? "Online" : stateName === "offline" ? "Reconnecting…" : "Connecting…";
        el.title = el.querySelector(".conn-text").textContent;
    }

    socket.on("connect", () => {
        state.connected = true;
        setConn("online");
        const token = load(TOKEN_KEY);
        if (token) {
            if (state.screen === "auth") setAuthLoading(true, "Restoring your login…");
            else if (!state.account) setScreen("loading");
            socket.emit("authenticateToken", { token });
        } else {
            state.account = null;
            setScreen("auth");
        }
    });

    socket.on("disconnect", (reason) => {
        state.connected = false;
        setConn("offline");
        if (reason !== "io client disconnect" && state.screen === "room") {
            toast("Connection lost — reconnecting…", "error", 2500);
        }
    });

    socket.io.on("reconnect_failed", () => setConn("offline"));
    socket.on("connect_error", () => setConn("offline"));

    // -----------------------------------------------------------------------
    // Auth
    // -----------------------------------------------------------------------

    function setAuthMode(mode) {
        state.authMode = mode === "register" ? "register" : "login";
        const reg = state.authMode === "register";
        $("loginTab").classList.toggle("active", !reg);
        $("registerTab").classList.toggle("active", reg);
        $("loginTab").setAttribute("aria-selected", String(!reg));
        $("registerTab").setAttribute("aria-selected", String(reg));
        $("confirmField").hidden = !reg;
        $("authHint").hidden = !reg;
        $("authPassword").autocomplete = reg ? "new-password" : "current-password";
        $("authSubmit").textContent = reg ? "Create account" : "Log in";
        setAuthMessage("");
    }

    function setAuthMessage(text, type = "") {
        $("authMessage").textContent = text || "";
        $("authMessage").className = `form-message ${type}`;
    }

    function setAuthLoading(loading, message) {
        const reg = state.authMode === "register";
        for (const id of ["authSubmit", "loginTab", "registerTab", "authUsername", "authPassword", "authConfirm"]) {
            $(id).disabled = loading;
        }
        $("authSubmit").textContent = loading
            ? reg ? "Creating account…" : "Logging in…"
            : reg ? "Create account" : "Log in";
        if (message !== undefined) setAuthMessage(message);
    }

    $("loginTab").addEventListener("click", () => setAuthMode("login"));
    $("registerTab").addEventListener("click", () => setAuthMode("register"));

    $("peekPassword").addEventListener("click", () => {
        const input = $("authPassword");
        const show = input.type === "password";
        input.type = show ? "text" : "password";
        $("peekPassword").setAttribute("aria-label", show ? "Hide password" : "Show password");
        $("peekPassword").textContent = show ? "🙈" : "👁";
    });

    $("authForm").addEventListener("submit", (e) => {
        e.preventDefault();
        const username = $("authUsername").value.trim();
        const password = $("authPassword").value;
        const reg = state.authMode === "register";

        if (!username) return fail("Enter your username.", "authUsername");
        if (reg && !/^[a-zA-Z0-9_]{3,20}$/.test(username)) {
            return fail("Usernames are 3–20 letters, numbers or underscores.", "authUsername");
        }
        if (!password) return fail("Enter your password.", "authPassword");
        if (reg && password.length < 6) return fail("Password needs at least 6 characters.", "authPassword");
        if (reg && password !== $("authConfirm").value) return fail("Passwords don't match.", "authConfirm");
        if (!socket.connected) return fail("Not connected to the server yet. Try again in a moment.");

        setAuthLoading(true, "");
        socket.emit(reg ? "registerAccount" : "loginAccount", { username, password });

        function fail(msg, focusId) {
            setAuthMessage(msg, "error");
            if (focusId) $(focusId).focus();
        }
    });

    socket.on("accountAuthenticated", ({ username, accountId, token } = {}) => {
        state.account = { username: username || "Player", accountId, token };
        if (token) store(TOKEN_KEY, token);
        setAuthLoading(false, "");
        $("authPassword").value = "";
        $("authConfirm").value = "";

        const initial = (username || "?").trim()[0]?.toUpperCase() || "?";
        $("accountInitial").textContent = initial;
        $("accountInitialBig").textContent = initial;
        $("accountName").textContent = username;
        $("accountNameBig").textContent = username;
        $("accountMenu").hidden = false;

        if (!state.profile.name) {
            state.profile.name = String(username || "").slice(0, MAX_NAME);
            $("displayName").value = state.profile.name;
        }

        // The server sends reconnectedToRoom right after this if we still have a seat.
        clearTimeout(state.restoreTimer);
        state.restoreTimer = setTimeout(() => {
            if (state.room && !state.roomConfirmed) {
                toast("Your seat in the party expired.", "error");
                resetRoomState();
            }
            if (!state.room) goHome();
        }, 450);
        state.roomConfirmed = false;
        emitLocal("account", state.account);
    });

    socket.on("accountError", (message) => {
        setAuthLoading(false, "");
        setAuthMessage(message || "Something went wrong.", "error");
    });

    socket.on("accountTokenInvalid", () => {
        store(TOKEN_KEY, null);
        state.account = null;
        resetRoomState();
        setAuthMode("login");
        setAuthLoading(false, "");
        setScreen("auth");
        setAuthMessage("Please log in.", "");
    });

    socket.on("accountLoggedOut", () => {
        store(TOKEN_KEY, null);
        state.account = null;
        resetRoomState();
        setAuthMode("login");
        setAuthLoading(false, "");
        setScreen("auth");
        setAuthMessage("You've been logged out. See you soon!", "success");
        emitLocal("account", null);
    });

    // Account menu
    function setMenuOpen(open) {
        $("accountDropdown").hidden = !open;
        $("accountButton").setAttribute("aria-expanded", String(open));
    }

    $("accountButton").addEventListener("click", (e) => {
        e.stopPropagation();
        setMenuOpen($("accountDropdown").hidden);
    });

    document.addEventListener("click", (e) => {
        if (!$("accountMenu").contains(e.target)) setMenuOpen(false);
    });

    document.addEventListener("keydown", (e) => {
        if (e.key !== "Escape") return;
        setMenuOpen(false);
        if (!$("modalOverlay").hidden) closeModal(null);
    });

    $("logoutButton").addEventListener("click", async () => {
        setMenuOpen(false);
        if (state.room) {
            const ok = await confirmDialog("Log out?", "You'll leave the party you're in.", "Log out", "btn-danger");
            if (!ok) return;
        }
        socket.emit("logoutAccount", { token: load(TOKEN_KEY) });
    });

    $("howToPlayMenu").addEventListener("click", () => {
        setMenuOpen(false);
        showHowToPlay();
    });
    $("howToPlayHero").addEventListener("click", showHowToPlay);

    // -----------------------------------------------------------------------
    // Home: profile
    // -----------------------------------------------------------------------

    function loadProfile() {
        try {
            const saved = JSON.parse(load(PROFILE_KEY) || "{}");
            if (typeof saved.name === "string") state.profile.name = saved.name.slice(0, MAX_NAME);
            if (AVATARS.includes(saved.avatar)) state.profile.avatar = saved.avatar;
        } catch {
            /* ignore */
        }
    }

    function saveProfile() {
        store(PROFILE_KEY, state.profile);
    }

    function renderAvatarPicker(animate) {
        const img = $("avatarPreview");
        img.src = avatarSrc(state.profile.avatar);
        img.alt = `Picture ${AVATARS.indexOf(state.profile.avatar) + 1} of ${AVATARS.length}`;
        if (animate) {
            img.classList.remove("swap");
            void img.offsetWidth;
            img.classList.add("swap");
        }
        for (const dot of $("avatarDots").children) {
            dot.setAttribute("aria-checked", String(dot.dataset.avatar === state.profile.avatar));
            dot.tabIndex = dot.dataset.avatar === state.profile.avatar ? 0 : -1;
        }
    }

    function setAvatar(file, animate = true) {
        state.profile.avatar = file;
        saveProfile();
        renderAvatarPicker(animate);
    }

    function stepAvatar(delta) {
        const i = AVATARS.indexOf(state.profile.avatar);
        setAvatar(AVATARS[(i + delta + AVATARS.length) % AVATARS.length]);
    }

    AVATARS.forEach((file, i) => {
        $("avatarDots").append(
            h(
                "button",
                {
                    class: "avatar-dot",
                    type: "button",
                    role: "radio",
                    "aria-label": `Picture ${i + 1}`,
                    dataset: { avatar: file },
                    onclick: () => setAvatar(file),
                    onkeydown: (e) => {
                        if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
                            e.preventDefault();
                            stepAvatar(e.key === "ArrowRight" ? 1 : -1);
                            $("avatarDots").querySelector('[aria-checked="true"]')?.focus();
                        }
                    }
                },
                avatarImg(file, "")
            )
        );
    });

    $("avatarPrev").addEventListener("click", () => stepAvatar(-1));
    $("avatarNext").addEventListener("click", () => stepAvatar(1));

    // Swipe on the big avatar (phones)
    {
        let startX = null;
        const frame = document.querySelector(".avatar-frame");
        frame.addEventListener("touchstart", (e) => (startX = e.touches[0].clientX), { passive: true });
        frame.addEventListener("touchend", (e) => {
            if (startX == null) return;
            const dx = e.changedTouches[0].clientX - startX;
            if (Math.abs(dx) > 35) stepAvatar(dx < 0 ? 1 : -1);
            startX = null;
        });
    }

    $("displayName").addEventListener("input", () => {
        state.profile.name = $("displayName").value.slice(0, MAX_NAME);
        saveProfile();
    });

    function validName() {
        const name = $("displayName").value.replace(/\s+/g, " ").trim();
        if (!name) {
            toast("Type the name everyone will see first.", "error");
            $("displayName").focus();
            return null;
        }
        return name.slice(0, MAX_NAME);
    }

    // -----------------------------------------------------------------------
    // Home: create / join
    // -----------------------------------------------------------------------

    function setBusy(button, busy) {
        if (!button) return;
        button.classList.toggle("is-loading", busy);
        button.disabled = busy;
        if (busy) {
            clearTimeout(button._busyTimer);
            button._busyTimer = setTimeout(() => setBusy(button, false), 6000);
        }
    }

    $("privateToggle").addEventListener("change", () => {
        const on = $("privateToggle").checked;
        $("createPass").hidden = !on;
        if (on) $("createPass").focus();
        else $("createPass").value = "";
    });

    $("createRoom").addEventListener("click", () => {
        const name = validName();
        if (!name) return;
        const isPrivate = $("privateToggle").checked;
        const passcode = $("createPass").value.trim();
        if (isPrivate && passcode.length < 2) {
            toast("Private parties need a passcode (2+ characters).", "error");
            $("createPass").focus();
            return;
        }
        setBusy($("createRoom"), true);
        socket.emit("createRoom", { displayName: name, avatar: state.profile.avatar, isPrivate, passcode });
    });

    $("joinCode").addEventListener("input", () => {
        const input = $("joinCode");
        const clean = input.value.toUpperCase().replace(/[^A-Z]/g, "").slice(0, 4);
        if (clean !== input.value) input.value = clean;
    });

    $("showJoinPass").addEventListener("click", () => {
        $("joinPass").hidden = false;
        $("showJoinPass").hidden = true;
        $("joinPass").focus();
    });

    function joinRoom(code, passcode) {
        const name = validName();
        if (!name) return;
        if (!/^[A-Z]{4}$/.test(code)) {
            toast("Room codes are 4 letters.", "error");
            $("joinCode").focus();
            return;
        }
        setBusy($("joinButton"), true);
        socket.emit("joinRoom", { room: code, passcode: passcode || "", displayName: name, avatar: state.profile.avatar });
    }

    $("joinForm").addEventListener("submit", (e) => {
        e.preventDefault();
        joinRoom($("joinCode").value.trim().toUpperCase(), $("joinPass").value.trim());
    });

    $("refreshRooms").addEventListener("click", () => {
        socket.emit("listRooms");
        $("refreshRooms").animate([{ transform: "rotate(0)" }, { transform: "rotate(360deg)" }], { duration: 400 });
    });

    function renderRooms() {
        const list = $("roomsList");
        list.replaceChildren();
        if (!state.rooms.length) {
            list.append(
                h(
                    "div",
                    { class: "empty-state" },
                    h("span", { class: "emoji" }, "💤"),
                    h("strong", null, "No public parties right now"),
                    h("span", null, "Start one and send your friends the code!")
                )
            );
            return;
        }
        state.rooms.forEach((room, i) => {
            const open = room.phase === "lobby";
            const full = room.players >= (room.maxPlayers || 12);
            list.append(
                h(
                    "article",
                    { class: "room-item", style: `animation-delay:${i * 40}ms` },
                    h(
                        "div",
                        { class: "room-item-top" },
                        h("span", { class: "room-item-code" }, room.code),
                        h("span", { class: `badge ${open ? "badge-open" : "badge-playing"}` }, open ? (full ? "Full" : "Open") : "Playing")
                    ),
                    h(
                        "div",
                        { class: "room-item-meta" },
                        room.hostName ? h("span", null, `👑 ${room.hostName}`) : null,
                        h("span", null, `👥 ${room.players}/${room.maxPlayers || 12}`),
                        !open ? h("span", null, `🎲 Round ${room.round}`) : null
                    ),
                    h(
                        "button",
                        {
                            class: "btn btn-blue btn-small btn-block",
                            type: "button",
                            disabled: !open || full,
                            onclick: () => {
                                $("joinCode").value = room.code;
                                joinRoom(room.code, "");
                            }
                        },
                        open ? (full ? "Full" : "Join party") : "Game in progress"
                    )
                )
            );
        });
    }

    socket.on("roomList", (list) => {
        state.rooms = Array.isArray(list) ? list : [];
        renderRooms();
    });

    setInterval(() => {
        if (state.screen === "home" && socket.connected && !document.hidden) socket.emit("listRooms");
    }, 12000);

    function goHome() {
        setScreen("home");
        $("displayName").value = state.profile.name;
        renderAvatarPicker(false);
        socket.emit("listRooms");
    }

    // -----------------------------------------------------------------------
    // Entering / leaving rooms
    // -----------------------------------------------------------------------

    function resetRoomState() {
        state.room = null;
        state.lobby = null;
        state.game = null;
        state.ui.selectedTraits = [];
        state.ui.selectedTwist = null;
        state.ui.pendingAction = null;
        state.ui.stage = { id: null, revealed: 0, twist: null };
        state.ui.renderKeys = {};
        state.ui.animKey = null;
        state.ui.celebrated = null;
        state.ui.matchShownFor = null;
        document.body.classList.remove("in-game");
        $("matchOverlay").hidden = true;
        setUrlRoom(null);
        emitLocal("room:leave");
    }

    function enterRoom(code, { isPrivate } = {}) {
        clearTimeout(state.restoreTimer);
        state.roomConfirmed = true;
        const changed = state.room?.code !== code;
        state.room = { code, isPrivate: !!isPrivate };
        if (changed) {
            state.game = null;
            state.ui.renderKeys = {};
        }
        setBusy($("createRoom"), false);
        setBusy($("joinButton"), false);
        $("topbarRoomCodeText").textContent = code;
        $("lobbyCode").textContent = code;
        setUrlRoom(code);
        setScreen("room");
        emitLocal("room:enter", { code });
    }

    socket.on("roomCreated", ({ room, isPrivate }) => {
        if (isPrivate) {
            const pass = $("createPass").value.trim();
            if (pass) toast(`Private party made! Passcode: ${pass}`, "success", 5000);
        }
        enterRoom(room, { isPrivate });
        showLobbyView();
    });

    socket.on("joined", ({ room, isPrivate }) => {
        $("joinCode").value = "";
        $("joinPass").value = "";
        enterRoom(room, { isPrivate });
        showLobbyView();
    });

    socket.on("reconnectedToRoom", ({ room, phase, name, avatar }) => {
        if (name) state.profile.name = name;
        if (AVATARS.includes(avatar)) state.profile.avatar = avatar;
        const wasIn = state.room?.code === room;
        enterRoom(room, { isPrivate: state.room?.isPrivate });
        if (phase === "lobby") showLobbyView();
        else showGameView();
        if (!wasIn) toast("Welcome back! You're still in the party.", "success");
    });

    socket.on("leftRoom", () => {
        resetRoomState();
        if (state.account) goHome();
    });

    socket.on("returnedToLobby", () => {
        state.game = null;
        state.ui.renderKeys = {};
        $("matchOverlay").hidden = true;
        showLobbyView();
    });

    socket.on("sessionReplaced", () => {
        resetRoomState();
        goHome();
        openModal({
            title: "Opened somewhere else",
            body: "You joined this party from another tab or device, so this one stepped out.",
            actions: [{ label: "OK", value: true, class: "btn-primary" }]
        });
    });

    socket.on("roomClosed", ({ message } = {}) => {
        resetRoomState();
        goHome();
        toast(message || "That party closed.", "error", 5000);
    });

    socket.on("createError", (msg) => {
        setBusy($("createRoom"), false);
        toast(msg, "error");
    });

    socket.on("joinError", (msg, meta) => {
        setBusy($("joinButton"), false);
        toast(msg, "error");
        if (meta?.needsPasscode) {
            $("joinPass").hidden = false;
            $("showJoinPass").hidden = true;
            $("joinPass").focus();
        }
    });

    socket.on("gameError", (msg) => {
        state.ui.pendingAction = null;
        setBusy($("startGame"), false);
        toast(msg, "error");
        if (state.game) renderGame(true);
    });

    async function leaveRoom() {
        const inGame = state.game && state.game.phase !== "lobby" && !$("gameView").hidden;
        const ok = await confirmDialog(
            inGame ? "Leave the game?" : "Leave the party?",
            inGame ? "Your score for this match will be lost." : "You can rejoin with the code while it's open.",
            "Leave",
            "btn-danger"
        );
        if (ok) socket.emit("leaveRoom");
    }

    $("leaveLobby").addEventListener("click", leaveRoom);
    $("leaveGame").addEventListener("click", leaveRoom);

    $("endGame").addEventListener("click", async () => {
        const ok = await confirmDialog("End the game?", "Everyone goes back to the lobby and scores reset.", "End game", "btn-danger");
        if (ok) socket.emit("returnToLobby");
    });

    $("topbarRoomCode").addEventListener("click", () => copyText(inviteLink(), "Invite link copied!"));
    $("copyCode").addEventListener("click", () => copyText(state.room?.code || "", "Room code copied!"));
    $("shareLink").addEventListener("click", async () => {
        const url = inviteLink();
        if (navigator.share) {
            try {
                await navigator.share({ title: "Lumpia Fart", text: `Join my Lumpia Fart party! Code: ${state.room?.code}`, url });
                return;
            } catch (e) {
                if (e?.name === "AbortError") return;
            }
        }
        copyText(url, "Invite link copied!");
    });

    // -----------------------------------------------------------------------
    // Lobby
    // -----------------------------------------------------------------------

    function showLobbyView() {
        $("lobbyView").hidden = false;
        $("gameView").hidden = true;
        document.body.classList.remove("in-game");
        renderLobby();
    }

    function showGameView() {
        $("lobbyView").hidden = true;
        $("gameView").hidden = false;
        document.body.classList.add("in-game");
    }

    socket.on("lobbyState", (lobby) => {
        if (!lobby || (state.room && lobby.room && lobby.room !== state.room.code)) return;
        state.lobby = lobby;
        if (state.room) state.room.isPrivate = !!lobby.isPrivate;
        if (lobby.phase === "lobby") {
            if (state.screen === "room") showLobbyView();
        } else if (state.game) {
            // Keep online/offline indicators fresh in-game.
            state.game.players = lobby.players;
            renderScores(state.game);
        }
    });

    function renderLobby() {
        const lobby = state.lobby;
        if (!lobby) return;
        const players = Object.entries(lobby.players || {});
        const myId = socket.id;
        const isHost = lobby.hostId === myId;
        const online = players.filter(([, p]) => p.connected).length;
        const max = lobby.maxPlayers || 12;
        const min = lobby.minPlayers || 2;

        $("lobbyCount").textContent = `${players.length}/${max}`;
        $("lobbyPrivateNote").hidden = !lobby.isPrivate;

        const grid = $("lobbyPlayers");
        grid.replaceChildren();
        players.forEach(([id, p], i) => {
            grid.append(
                h(
                    "div",
                    {
                        class: `player-tile${id === myId ? " is-me" : ""}${p.connected ? "" : " offline"}`,
                        style: `animation-delay:${i * 40}ms`
                    },
                    p.isHost ? h("span", { class: "crown", "aria-hidden": "true" }, "👑") : null,
                    avatarImg(p.avatar, ""),
                    h("span", { class: "player-tile-name", title: p.name }, p.name),
                    !p.connected
                        ? h("span", { class: "tag off" }, "Offline")
                        : id === myId
                            ? h("span", { class: "tag you" }, p.isHost ? "You · Host" : "You")
                            : p.isHost
                                ? h("span", { class: "tag host" }, "Host")
                                : h("span", { class: "tag" }, "Ready")
                )
            );
        });
        const need = Math.max(0, min - players.length);
        for (let i = 0; i < Math.max(need, players.length < max ? 1 : 0); i++) {
            grid.append(h("div", { class: "player-slot-empty" }, need > 0 ? "Waiting for a player…" : "+ Invite more friends"));
        }

        $("startGame").hidden = !isHost;
        $("startGame").disabled = online < min;
        setBusy($("startGame"), false);
        $("startGame").disabled = online < min;

        const waiting = $("lobbyWaiting");
        if (isHost) {
            waiting.textContent =
                online < min ? `Need at least ${min} players online to start.` : `${online} players ready. Start whenever!`;
        } else {
            const hostName = lobby.players[lobby.hostId]?.name || "the host";
            waiting.textContent = `Waiting for ${hostName} to start…`;
        }
        $("lobbySubtitle").textContent =
            players.length < min ? "Share the code so friends can join." : "First to 5 hires wins the match.";
    }

    $("startGame").addEventListener("click", () => {
        setBusy($("startGame"), true);
        socket.emit("startGame");
    });

    // -----------------------------------------------------------------------
    // Game
    // -----------------------------------------------------------------------

    socket.on("gameState", (s) => {
        if (!s || (state.room && s.room && s.room !== state.room.code)) return;
        const prev = state.game;
        state.game = s;

        // Reset local selections when the round/phase/candidate changes.
        if (!prev || prev.round !== s.round || prev.phase !== s.phase) {
            state.ui.selectedTraits = [];
        }
        if (!prev || prev.currentCandidateId !== s.currentCandidateId || !s.canAssignTwist) {
            state.ui.selectedTwist = null;
        }
        // Any fresh state from the server answers our last click; re-enable buttons.
        state.ui.pendingAction = null;

        if (state.screen !== "room" && state.room) setScreen("room");
        showGameView();
        renderGame();
    });

    const PHASE_ORDER = ["chooseJob", "chooseTraits", "reveal", "judge"];

    function nameOf(s, id) {
        return s.players?.[id]?.name || s.submissions?.[id]?.name || "Someone";
    }

    function avatarOf(s, id) {
        return s.players?.[id]?.avatar || s.submissions?.[id]?.avatar || AVATARS[0];
    }

    function setBanner(emoji, text, kind = "") {
        const banner = $("phaseBanner");
        const key = emoji + text + kind;
        if (banner.dataset.key === key) return;
        banner.dataset.key = key;
        banner.className = `banner ${kind}`;
        banner.replaceChildren(h("span", { class: "banner-emoji", "aria-hidden": "true" }, emoji), h("span", null, text));
    }

    function renderGame(force = false) {
        const s = state.game;
        if (!s) return;
        if (force) state.ui.renderKeys = {};

        // HUD
        $("hudJob").textContent = s.currentJob || (s.phase === "chooseJob" ? "Picking a job…" : "—");
        $("hudRound").textContent = `Round ${s.round || 1}`;
        $("hudInterviewerName").textContent = s.isInterviewer ? "You're interviewing" : `${s.interviewerName} interviews`;
        $("hudInterviewerAvatar").src = avatarSrc(avatarOf(s, s.interviewerId));
        const phaseIdx = PHASE_ORDER.indexOf(s.phase);
        for (const li of $("stepper").children) {
            const idx = PHASE_ORDER.indexOf(li.dataset.step);
            li.className = idx < phaseIdx || (s.phase === "judge" && s.winnerId && idx === phaseIdx) ? "done" : idx === phaseIdx ? "current" : "";
            if (idx === phaseIdx) li.setAttribute("aria-current", "step");
            else li.removeAttribute("aria-current");
        }
        $("endGame").hidden = !s.isHost;
        $("scoreGoal").textContent = `First to ${s.matchWinScore} hires wins`;

        renderScores(s);
        renderPhase(s);
        renderMatchOver(s);

        // Celebrate a hire once.
        if (s.phase === "judge" && s.winnerId) {
            const key = `${s.round}:${s.winnerId}`;
            if (state.ui.celebrated !== key) {
                state.ui.celebrated = key;
                confetti(s.winnerId === s.myId ? 160 : 90);
            }
        }
    }

    function renderScores(s) {
        const list = s.leaderboard || [];
        const key = JSON.stringify([list, s.interviewerId, s.players && Object.values(s.players).map((p) => p.connected)]);
        if (state.ui.renderKeys.scores === key) return;
        state.ui.renderKeys.scores = key;

        const ol = $("scoreList");
        ol.replaceChildren();
        list.forEach((p) => {
            const connected = s.players?.[p.id]?.connected !== false;
            const pct = Math.min(100, (p.score / (s.matchWinScore || 5)) * 100);
            ol.append(
                h(
                    "li",
                    {
                        class: `score-row${p.id === s.myId ? " me" : ""}${connected ? "" : " offline"}${p.id === s.interviewerId ? " interviewer" : ""}`,
                        title: `${p.name}: ${p.score} hire${p.score === 1 ? "" : "s"}${p.id === s.interviewerId ? " (interviewer)" : ""}${connected ? "" : " — offline"}`
                    },
                    avatarImg(p.avatar, ""),
                    h(
                        "div",
                        { class: "score-info" },
                        h("span", { class: "score-name" }, (p.id === s.interviewerId ? "🎤 " : "") + p.name + (p.id === s.myId ? " (you)" : "")),
                        h("div", { class: "score-bar" }, h("div", { class: "score-fill", style: `width:${pct}%` }))
                    ),
                    h("span", { class: "score-num" }, String(p.score))
                )
            );
        });
    }

    function renderPhase(s) {
        const me = s.myId;
        const body = $("phaseBody");
        // Only play the "deal" animations when the situation actually changes,
        // not every time you tap a card.
        const animKey = JSON.stringify([s.phase, s.round, s.currentCandidateId, s.isInterviewer, s.submitted, s.canAssignTwist, s.canEndTurn, !!s.winnerId, (s.revealed?.[s.currentCandidateId] || []).length]);
        body.classList.toggle("no-anim", state.ui.animKey === animKey);
        state.ui.animKey = animKey;
        const interviewer = nameOf(s, s.interviewerId);
        let key;

        switch (s.phase) {
            case "chooseJob": {
                if (s.isInterviewer) {
                    setBanner("🎤", "You're the interviewer! Pick the job everyone is applying for.", "turn");
                    key = JSON.stringify(["job", s.round, s.jobOptions, state.ui.pendingAction]);
                    if (state.ui.renderKeys.phase === key) return;
                    setChildren(body, 
                        h(
                            "section",
                            { class: "card sticker" },
                            h("h3", { class: "section-title" }, "Pick a job"),
                            h(
                                "div",
                                { class: "card-grid" },
                                (s.jobOptions || []).map((job, i) =>
                                    h(
                                        "button",
                                        {
                                            class: "play-card-btn job",
                                            type: "button",
                                            dataset: { kind: "Job" },
                                            style: `animation-delay:${i * 60}ms`,
                                            disabled: !!state.ui.pendingAction,
                                            onclick: () => {
                                                state.ui.pendingAction = "job";
                                                socket.emit("pickJob", job);
                                                renderGame();
                                            }
                                        },
                                        job
                                    )
                                )
                            )
                        )
                    );
                } else {
                    setBanner("🧐", `${interviewer} is picking a job…`);
                    key = JSON.stringify(["jobwait", s.round, s.interviewerId]);
                    if (state.ui.renderKeys.phase === key) return;
                    setChildren(body, 
                        waitingCard("💼", `${interviewer} is choosing the job`, "Next you'll get 6 trait cards and secretly pick 3 for your résumé.")
                    );
                }
                break;
            }

            case "chooseTraits": {
                const candidates = s.candidates || [];
                const progress = progressChips(s, candidates, s.lockedIn || []);
                const lockedCount = (s.lockedIn || []).length;

                if (s.isInterviewer) {
                    setBanner("⏳", `Candidates are building their résumés (${lockedCount}/${candidates.length} locked in).`);
                    key = JSON.stringify(["traitwait-int", s.round, s.lockedIn, candidates]);
                    if (state.ui.renderKeys.phase === key) return;
                    setChildren(body, 
                        waitingCard("📝", "Candidates are picking their traits", "Get your toughest interview voice ready.", progress)
                    );
                } else if (s.submitted) {
                    setBanner("✅", `Résumé locked in! Waiting for the others (${lockedCount}/${candidates.length}).`, "good");
                    key = JSON.stringify(["traitwait", s.round, s.lockedIn, candidates, s.myTraits]);
                    if (state.ui.renderKeys.phase === key) return;
                    setChildren(body, 
                        waitingCard(
                            "🤫",
                            "Your secret résumé",
                            null,
                            h("div", { class: "card-grid", style: "width:100%;max-width:640px" },
                                (s.myTraits || []).map((t) => h("div", { class: "play-card-btn selected", dataset: { kind: "Your trait" } }, t))
                            ),
                            h("p", { class: "muted", style: "margin-top:8px;font-weight:800" }, "Waiting on:"),
                            progress
                        )
                    );
                } else {
                    const sel = state.ui.selectedTraits;
                    setBanner("🃏", `Pick 3 traits for your ${s.currentJob} résumé. You'll reveal them one at a time.`, "turn");
                    key = JSON.stringify(["hand", s.round, s.hand, sel, state.ui.pendingAction]);
                    if (state.ui.renderKeys.phase === key) return;
                    const fresh = state.ui.renderKeys.phase?.startsWith('["hand",' + s.round) ? false : true;
                    setChildren(body, 
                        h(
                            "section",
                            { class: "card sticker" },
                            h("h3", { class: "section-title" }, "Your hand", h("span", { class: "count-chip" }, `${sel.length}/3 picked`)),
                            h(
                                "div",
                                { class: "card-grid" },
                                (s.hand || []).map((trait, i) => {
                                    const picked = sel.includes(trait);
                                    return h(
                                        "button",
                                        {
                                            class: `play-card-btn${picked ? " selected" : ""}`,
                                            type: "button",
                                            "aria-pressed": String(picked),
                                            dataset: { kind: "Trait" },
                                            style: fresh ? `animation-delay:${i * 50}ms` : "animation:none",
                                            disabled: !!state.ui.pendingAction,
                                            onclick: () => toggleTrait(trait)
                                        },
                                        h("span", { class: "check", "aria-hidden": "true" }, picked ? String(sel.indexOf(trait) + 1) : ""),
                                        trait
                                    );
                                })
                            )
                        ),
                        h(
                            "div",
                            { class: "action-bar" },
                            h("span", { class: "hint" }, sel.length === 3 ? "Looking employable. Lock it in!" : `Pick ${3 - sel.length} more`),
                            h(
                                "button",
                                {
                                    class: "btn btn-green btn-big",
                                    type: "button",
                                    disabled: sel.length !== 3 || !!state.ui.pendingAction,
                                    onclick: () => {
                                        state.ui.pendingAction = "submit";
                                        socket.emit("submitTraits", sel.slice());
                                        renderGame();
                                    }
                                },
                                state.ui.pendingAction === "submit" ? "Locking…" : "🔒 Lock in résumé"
                            )
                        )
                    );
                }
                break;
            }

            case "reveal": {
                const cur = s.currentCandidateId;
                const curName = nameOf(s, cur);
                const revealed = s.revealed?.[cur] || [];
                const twist = s.currentCandidateTwist;
                const isMe = cur === me;
                const isLast = s.stageIndex >= s.stageTotal - 1;

                if (isMe) {
                    if (revealed.length < 3) setBanner("🌟", "You're on stage! Reveal a trait, then sell it — out loud or in chat.", "turn");
                    else if (!twist) setBanner("😬", `All revealed! ${interviewer} is running your background check…`);
                    else setBanner("🫠", "Background check is in. Explain yourself!", "turn");
                } else if (s.isInterviewer) {
                    if (revealed.length < 3) setBanner("👂", `${curName} is pitching (${revealed.length}/3 traits revealed). Grill them!`);
                    else if (!twist) setBanner("🕵️", `Pick a background-check twist for ${curName}.`, "turn");
                    else setBanner("➡️", `Let ${curName} explain the twist, then move on.`, "turn");
                } else {
                    setBanner("🍅", `${curName} is on stage (${revealed.length}/3 revealed). Tap their résumé to throw a tomato!`);
                }

                key = JSON.stringify([
                    "reveal", s.round, cur, revealed, twist, s.isInterviewer, isMe, s.twistBank,
                    state.ui.selectedTwist, state.ui.pendingAction, s.canAssignTwist, s.canEndTurn,
                    s.submissions, s.myTraits
                ]);
                if (state.ui.renderKeys.phase === key) return;

                // Animation bookkeeping
                const prevStage = state.ui.stage;
                const sameCandidate = prevStage.id === cur;
                const newFrom = sameCandidate ? prevStage.revealed : revealed.length; // only animate truly new lines
                const twistIsNew = sameCandidate && !prevStage.twist && !!twist;
                state.ui.stage = { id: cur, revealed: revealed.length, twist };

                const resume = resumeSheet(s, cur, revealed, twist, { newFrom, twistIsNew, enter: !sameCandidate });

                let controls = null;
                if (isMe && revealed.length < 3) {
                    const remaining = (s.myTraits || []).filter((t) => !revealed.includes(t));
                    controls = h(
                        "div",
                        { class: "stage-controls" },
                        h("h3", { class: "section-title" }, "Reveal your next trait"),
                        h(
                            "div",
                            { class: "card-grid" },
                            remaining.map((t, i) =>
                                h(
                                    "button",
                                    {
                                        class: "play-card-btn",
                                        type: "button",
                                        dataset: { kind: "Tap to reveal" },
                                        style: `animation-delay:${i * 60}ms`,
                                        disabled: !!state.ui.pendingAction,
                                        onclick: () => {
                                            state.ui.pendingAction = "reveal";
                                            socket.emit("revealTrait", t);
                                            renderGame();
                                        }
                                    },
                                    t
                                )
                            )
                        )
                    );
                } else if (s.isInterviewer && s.canAssignTwist) {
                    const bank = s.twistBank || [];
                    controls = h(
                        "div",
                        { class: "stage-controls" },
                        h("h3", { class: "section-title" }, "🕵️ Background check — pick a twist"),
                        h(
                            "div",
                            { class: "card-grid" },
                            bank.map((t, i) =>
                                h(
                                    "button",
                                    {
                                        class: `play-card-btn twist${state.ui.selectedTwist === t ? " selected" : ""}`,
                                        type: "button",
                                        "aria-pressed": String(state.ui.selectedTwist === t),
                                        dataset: { kind: "Twist" },
                                        style: `animation-delay:${i * 60}ms`,
                                        disabled: !!state.ui.pendingAction,
                                        onclick: () => {
                                            state.ui.selectedTwist = state.ui.selectedTwist === t ? null : t;
                                            renderGame();
                                        }
                                    },
                                    h("span", { class: "check", "aria-hidden": "true" }, state.ui.selectedTwist === t ? "✓" : ""),
                                    t
                                )
                            )
                        ),
                        h(
                            "div",
                            { class: "action-bar" },
                            h("span", { class: "hint" }, state.ui.selectedTwist ? "Ooh, spicy." : "Choose one twist"),
                            h(
                                "button",
                                {
                                    class: "btn btn-primary btn-big",
                                    type: "button",
                                    disabled: !state.ui.selectedTwist || !!state.ui.pendingAction,
                                    onclick: () => {
                                        state.ui.pendingAction = "twist";
                                        socket.emit("assignTwist", { targetId: cur, twist: state.ui.selectedTwist });
                                        renderGame();
                                    }
                                },
                                "Reveal background check"
                            )
                        )
                    );
                } else if (s.isInterviewer && s.canEndTurn) {
                    controls = h(
                        "div",
                        { class: "stage-controls" },
                        h(
                            "div",
                            { class: "action-bar", style: "position:static" },
                            h("span", { class: "hint" }, isLast ? "That was the last candidate." : `Next up: candidate ${s.stageIndex + 2} of ${s.stageTotal}`),
                            h(
                                "button",
                                {
                                    class: "btn btn-blue btn-big",
                                    type: "button",
                                    disabled: !!state.ui.pendingAction,
                                    onclick: () => {
                                        state.ui.pendingAction = "end";
                                        socket.emit("endTurn");
                                        renderGame();
                                    }
                                },
                                isLast ? "Time to hire ▶" : "Next candidate ▶"
                            )
                        )
                    );
                }

                // Candidates already interviewed this round
                const done = Object.values(s.submissions || {}).filter((c) => c.id !== cur && c.twist);
                setChildren(body, 
                    h(
                        "section",
                        { class: `stage${controls ? "" : " solo"}` },
                        h("div", { class: "stage-count" }, `Interview ${Math.min(s.stageIndex + 1, s.stageTotal)} of ${s.stageTotal}`),
                        resume,
                        controls
                    ),
                    done.length
                        ? h(
                            "section",
                            null,
                            h("h3", { class: "section-title" }, "Already interviewed"),
                            h("div", { class: "lineup" }, done.map((c) => miniResume(s, c)))
                        )
                        : null
                );
                break;
            }

            case "judge": {
                const subs = Object.values(s.submissions || {});
                const winner = s.winnerId ? s.submissions[s.winnerId] : null;

                if (winner) {
                    const wName = s.winnerId === me ? "You" : winner.name;
                    setBanner("🎉", `${wName} got hired as ${s.currentJob}!`, "good");
                } else if (s.isInterviewer) {
                    setBanner("🤝", "Decision time! Hire one candidate.", "turn");
                } else {
                    setBanner("🤔", `${interviewer} is deciding who to hire…`);
                }

                key = JSON.stringify(["judge", s.round, s.submissions, s.isInterviewer, s.winnerId, s.matchOver, state.ui.pendingAction]);
                if (state.ui.renderKeys.phase === key) return;

                const lineup = h(
                    "div",
                    { class: "lineup" },
                    subs.map((c) =>
                        miniResume(s, c, {
                            hire: s.isInterviewer && !s.winnerId,
                            loser: !!s.winnerId && !c.winner
                        })
                    )
                );

                let footer = null;
                if (winner && !s.matchOver) {
                    footer = s.isInterviewer
                        ? h(
                            "div",
                            { class: "action-bar" },
                            h("span", { class: "hint" }, `Next interviewer: ${nameOf(s, nextInterviewer(s))}`),
                            h(
                                "button",
                                {
                                    class: "btn btn-primary btn-big",
                                    type: "button",
                                    disabled: !!state.ui.pendingAction,
                                    onclick: () => {
                                        state.ui.pendingAction = "next";
                                        socket.emit("nextRound");
                                        renderGame();
                                    }
                                },
                                "Next round ▶"
                            )
                        )
                        : h("p", { class: "waiting-text", style: "text-align:center" }, `Waiting for ${interviewer} to start the next round…`);
                }

                setChildren(body, 
                    h("section", null, h("h3", { class: "section-title" }, `Candidates for ${s.currentJob}`), lineup),
                    footer
                );
                break;
            }

            default:
                setChildren(body);
        }

        state.ui.renderKeys.phase = key;
    }

    function nextInterviewer(s) {
        const ids = Object.keys(s.players || {});
        const i = ids.indexOf(s.interviewerId);
        return ids[(i + 1) % ids.length];
    }

    function toggleTrait(trait) {
        const sel = state.ui.selectedTraits;
        const i = sel.indexOf(trait);
        if (i >= 0) sel.splice(i, 1);
        else if (sel.length >= 3) {
            toast("You can only keep 3 — tap one to drop it.", "info", 2000);
            return;
        } else sel.push(trait);
        renderGame();
    }

    function waitingCard(emoji, title, text, ...extra) {
        return h(
            "section",
            { class: "card sticker waiting-card" },
            h("div", { class: "big-emoji", "aria-hidden": "true" }, emoji),
            h("h3", null, title),
            text ? h("p", { class: "muted", style: "font-weight:700;max-width:420px" }, text) : null,
            ...extra
        );
    }

    function progressChips(s, ids, doneIds) {
        return h(
            "div",
            { class: "progress-people" },
            ids.map((id) =>
                h(
                    "span",
                    { class: `person-chip ${doneIds.includes(id) ? "done" : "pending"}` },
                    avatarImg(avatarOf(s, id), ""),
                    id === s.myId ? "You" : nameOf(s, id)
                )
            )
        );
    }

    function resumeSheet(s, id, revealed, twist, { newFrom = 99, twistIsNew = false, enter = false } = {}) {
        const placeholders = ["First qualification pending…", "Second qualification pending…", "Third qualification pending…"];
        return h(
            "article",
            { class: `resume${enter ? " enter" : ""}`, "aria-label": `${nameOf(s, id)}'s résumé` },
            h(
                "div",
                { class: "resume-head" },
                h(
                    "div",
                    null,
                    h("div", { class: "resume-name" }, id === s.myId ? `${nameOf(s, id)} (you)` : nameOf(s, id)),
                    h("div", { class: "resume-role" }, `Applying for: ${s.currentJob || "—"}`),
                    h("div", { class: "resume-sub" }, `${revealed.length}/3 revealed`)
                ),
                h("div", { class: "resume-photo" }, avatarImg(avatarOf(s, id), ""))
            ),
            h(
                "div",
                { class: "resume-section" },
                h("div", { class: "resume-section-title" }, "Qualifications"),
                [0, 1, 2].map((i) =>
                    revealed[i]
                        ? h("div", { class: `resume-line${i >= newFrom ? " new" : ""}` }, revealed[i])
                        : h("div", { class: "resume-line empty" }, placeholders[i])
                )
            ),
            h(
                "div",
                { class: "resume-section" },
                h("div", { class: "resume-section-title" }, "Background check"),
                twist
                    ? h("div", { class: `resume-twist${twistIsNew ? " new" : ""}` }, "⚠️ " + twist)
                    : h("div", { class: "resume-twist pending" }, revealed.length < 3 ? "Pending…" : "Running check…")
            )
        );
    }

    function miniResume(s, c, { hire = false, loser = false } = {}) {
        const traits = c.traits || [];
        return h(
            "article",
            { class: `mini-resume${c.winner ? " winner" : ""}${loser ? " loser" : ""}` },
            h(
                "div",
                { class: "mini-head" },
                avatarImg(c.avatar, ""),
                h("div", null, h("div", { class: "mini-name" }, c.id === s.myId ? `${c.name} (you)` : c.name), h("div", { class: "resume-sub" }, "Candidate"))
            ),
            h(
                "div",
                null,
                traits.length
                    ? traits.map((t) => h("div", { class: "resume-line" }, t))
                    : h("div", { class: "resume-line empty" }, "Not revealed")
            ),
            c.twist ? h("div", { class: "resume-twist" }, "⚠️ " + c.twist) : null,
            c.winner ? h("div", { class: "hired-stamp" }, "HIRED") : null,
            hire
                ? h(
                    "button",
                    {
                        class: "btn btn-green btn-block",
                        type: "button",
                        disabled: !!state.ui.pendingAction,
                        onclick: async () => {
                            const ok = await confirmDialog(`Hire ${c.name}?`, `${c.name} becomes the new ${s.currentJob}.`, "Hire!", "btn-green");
                            if (!ok) return;
                            state.ui.pendingAction = "hire";
                            socket.emit("selectWinner", c.id);
                            renderGame();
                        }
                    },
                    "🤝 Hire"
                )
                : null
        );
    }

    function renderMatchOver(s) {
        const overlay = $("matchOverlay");
        if (!s.matchOver) {
            overlay.hidden = true;
            state.ui.matchShownFor = null;
            return;
        }
        const key = JSON.stringify([s.matchWinner, s.leaderboard, s.isHost, state.ui.pendingAction]);
        if (state.ui.matchShownFor === key && !overlay.hidden) return;
        const firstShow = !state.ui.matchShownFor;
        state.ui.matchShownFor = key;

        const winnerName = s.matchWinner === s.myId ? "You win" : `${nameOf(s, s.matchWinner)} wins`;
        $("matchTitle").textContent = `${winnerName} the match!`;
        $("matchWinnerAvatar").src = avatarSrc(avatarOf(s, s.matchWinner));

        const medals = ["🥇", "🥈", "🥉"];
        $("finalScores").replaceChildren(
            ...(s.leaderboard || []).map((p, i) =>
                h(
                    "li",
                    null,
                    h("span", { class: "place" }, medals[i] || String(i + 1)),
                    h("span", { class: "fs-name" }, p.name + (p.id === s.myId ? " (you)" : "")),
                    h("span", { class: "fs-score" }, String(p.score))
                )
            )
        );

        const actions = $("matchActions");
        actions.replaceChildren();
        if (s.isHost) {
            actions.append(
                h("button", { class: "btn btn-ghost", type: "button", disabled: !!state.ui.pendingAction, onclick: () => socket.emit("returnToLobby") }, "Back to lobby"),
                h(
                    "button",
                    {
                        class: "btn btn-primary",
                        type: "button",
                        disabled: !!state.ui.pendingAction,
                        onclick: () => {
                            state.ui.pendingAction = "restart";
                            socket.emit("restartMatch");
                            renderMatchOver(state.game);
                        }
                    },
                    "Play again 🔁"
                )
            );
        } else {
            actions.append(
                h("p", { class: "waiting-text", style: "width:100%;text-align:center" }, `Waiting for ${nameOf(s, s.hostId)} (host) to start another match…`),
                h("button", { class: "btn btn-ghost", type: "button", onclick: leaveRoom }, "Leave party")
            );
        }

        if (firstShow) {
            // Let the hire celebration land before covering the board.
            overlay.hidden = true;
            setTimeout(() => {
                if (state.game?.matchOver) {
                    overlay.hidden = false;
                    confetti(220);
                }
            }, 1600);
        } else {
            overlay.hidden = false;
        }
    }

    // -----------------------------------------------------------------------
    // Boot
    // -----------------------------------------------------------------------

    function boot() {
        loadProfile();
        $("displayName").value = state.profile.name;
        renderAvatarPicker(false);
        setAuthMode("login");
        renderRooms();

        const params = new URLSearchParams(location.search);
        const invite = (params.get("room") || "").toUpperCase().replace(/[^A-Z]/g, "").slice(0, 4);
        if (invite.length === 4) $("joinCode").value = invite;

        setScreen("loading");
        socket.connect();

        // If we can't reach the server quickly, still show the login form.
        setTimeout(() => {
            if (state.screen === "loading" && !load(TOKEN_KEY)) setScreen("auth");
        }, 4000);
    }

    window.LF = Object.freeze({
        socket,
        state,
        bus,
        h,
        avatarSrc,
        toast
    });

    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot, { once: true });
    else boot();
})();
