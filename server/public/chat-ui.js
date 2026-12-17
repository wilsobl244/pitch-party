/*
    Lumpia Fart — party chat
    Desktop (≥1024px): docked in the right sidebar, always open.
    Tablet: slide-in drawer. Phone: full-height sheet that stays above the keyboard.
*/
(() => {
    "use strict";

    const LF = window.LF;
    if (!LF) {
        console.error("chat-ui.js needs app.js loaded first.");
        return;
    }

    const { socket, state, bus, h, avatarSrc } = LF;
    const MAX_LEN = 200;
    const DESKTOP = window.matchMedia("(min-width: 1024px)");

    const chat = {
        inRoom: false,
        open: false,
        unread: 0,
        ids: new Set(),
        lastSender: null,
        lastTime: 0,
        typing: new Map(),
        typingActive: false,
        typingTimer: null,
        sending: false
    };

    // ---------------------------------------------------------------------
    // DOM
    // ---------------------------------------------------------------------

    const sendIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 12l16-8-6 16-2.5-6.5z" fill="currentColor" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg>';

    const fab = h(
        "button",
        { class: "chat-fab", id: "chatFab", type: "button", "aria-label": "Open party chat", "aria-expanded": "false", hidden: true },
        h("span", { class: "fab-icon", "aria-hidden": "true" }, "💬"),
        h("span", { class: "fab-text" }, "Chat"),
        h("span", { class: "chat-unread", id: "chatUnread", hidden: true }, "0")
    );

    const backdrop = h("div", { class: "chat-backdrop", "aria-hidden": "true" });

    const messages = h("div", { class: "chat-messages", role: "log", "aria-live": "polite", "aria-label": "Chat messages" });
    const jump = h("button", { class: "chat-jump", type: "button", hidden: true }, "↓ New messages");
    const typingEl = h("div", { class: "chat-typing", "aria-live": "polite" });
    const statusEl = h("div", { class: "chat-status", hidden: true });
    const input = h("textarea", {
        class: "chat-input",
        rows: "1",
        maxlength: String(MAX_LEN),
        placeholder: "Say something…",
        autocomplete: "off",
        enterkeyhint: "send",
        "aria-label": "Chat message"
    });
    const sendBtn = h("button", { class: "btn btn-blue chat-send", type: "submit", "aria-label": "Send", disabled: true });
    sendBtn.innerHTML = sendIcon;
    const errorEl = h("span", { class: "chat-error", "aria-live": "assertive" });
    const countEl = h("span", { class: "chat-count" }, `0/${MAX_LEN}`);
    const roomLabel = h("small", null, "");
    const closeBtn = h("button", { class: "chat-close", type: "button", "aria-label": "Close chat" }, "×");

    const form = h("form", { class: "chat-form", novalidate: true }, input, sendBtn, h("div", { class: "chat-meta-row" }, errorEl, countEl));

    const panel = h(
        "section",
        { class: "chat-panel sticker", id: "chatPanel", "aria-label": "Party chat" },
        h(
            "header",
            { class: "chat-header" },
            h("div", { class: "chat-title" }, h("span", { "aria-hidden": "true" }, "💬"), "Party chat", roomLabel),
            closeBtn
        ),
        statusEl,
        h("div", { class: "chat-body" }, messages, jump),
        typingEl,
        form
    );

    document.getElementById("chatMount").append(panel);
    document.body.append(backdrop, fab);

    // ---------------------------------------------------------------------
    // Helpers
    // ---------------------------------------------------------------------

    function isDesktop() {
        return DESKTOP.matches;
    }

    function cleanText(v) {
        return String(v ?? "").replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "").trim();
    }

    function timeLabel(ts) {
        const d = new Date(Number(ts) || Date.now());
        return d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    }

    function nearBottom() {
        return messages.scrollHeight - messages.scrollTop - messages.clientHeight < 80;
    }

    function scrollToBottom(smooth = true) {
        messages.scrollTo({ top: messages.scrollHeight, behavior: smooth ? "smooth" : "auto" });
        jump.hidden = true;
    }

    function isOwn(msg) {
        const acct = state.account?.accountId;
        if (acct && msg.playerId) return String(msg.playerId) === String(acct);
        return !!msg.socketId && msg.socketId === socket.id;
    }

    function setUnread(n) {
        chat.unread = Math.max(0, n);
        const badge = document.getElementById("chatUnread");
        badge.hidden = chat.unread === 0;
        badge.textContent = chat.unread > 99 ? "99+" : String(chat.unread);
        fab.setAttribute("aria-label", chat.unread ? `Open party chat (${chat.unread} unread)` : "Open party chat");
    }

    function showError(text) {
        errorEl.textContent = text || "";
        clearTimeout(showError.t);
        if (text) showError.t = setTimeout(() => (errorEl.textContent = ""), 4000);
    }

    function setStatus(text, ok = false) {
        statusEl.hidden = !text;
        statusEl.textContent = text || "";
        statusEl.classList.toggle("ok", ok);
    }

    function updateComposer() {
        const len = Array.from(input.value).length;
        countEl.textContent = `${len}/${MAX_LEN}`;
        countEl.classList.toggle("warn", len > MAX_LEN * 0.85);
        countEl.hidden = len === 0;
        sendBtn.disabled = chat.sending || !cleanText(input.value) || !chat.inRoom || !socket.connected;
    }

    function autosize() {
        input.style.height = "auto";
        const max = 120;
        input.style.height = Math.min(input.scrollHeight, max) + "px";
        input.style.overflowY = input.scrollHeight > max ? "auto" : "hidden";
    }

    // ---------------------------------------------------------------------
    // Open / close (mobile + tablet)
    // ---------------------------------------------------------------------

    function syncViewport() {
        const vv = window.visualViewport;
        const root = document.documentElement.style;
        if (vv && !isDesktop()) {
            root.setProperty("--vv-height", `${Math.round(vv.height)}px`);
            root.setProperty("--vv-top", `${Math.round(vv.offsetTop)}px`);
        } else {
            root.setProperty("--vv-height", "100dvh");
            root.setProperty("--vv-top", "0px");
        }
    }

    function setOpen(open) {
        if (isDesktop()) {
            chat.open = chat.inRoom;
            panel.classList.remove("open");
            backdrop.classList.remove("show");
            document.body.classList.remove("no-scroll");
            fab.hidden = true;
            if (chat.open) setUnread(0);
            return;
        }

        chat.open = !!open && chat.inRoom;
        panel.classList.toggle("open", chat.open);
        backdrop.classList.toggle("show", chat.open);
        document.body.classList.toggle("no-scroll", chat.open);
        fab.setAttribute("aria-expanded", String(chat.open));
        fab.hidden = !chat.inRoom || chat.open;
        panel.setAttribute("aria-hidden", String(!chat.open));
        panel.inert = !chat.open;

        if (chat.open) {
            syncViewport();
            setUnread(0);
            requestAnimationFrame(() => scrollToBottom(false));
            // Focusing pops the keyboard on phones; only do it on tablets where it's less disruptive.
            if (window.innerWidth >= 640) setTimeout(() => input.focus({ preventScroll: true }), 280);
        } else if (panel.contains(document.activeElement)) {
            document.activeElement.blur();
            fab.focus({ preventScroll: true });
        }
    }

    function applyLayout() {
        if (isDesktop()) {
            panel.inert = false;
            panel.removeAttribute("aria-hidden");
            setOpen(true);
        } else {
            setOpen(false);
        }
    }

    fab.addEventListener("click", () => setOpen(true));
    closeBtn.addEventListener("click", () => setOpen(false));
    backdrop.addEventListener("click", () => setOpen(false));
    document.addEventListener("keydown", (e) => {
        if (e.key === "Escape" && chat.open && !isDesktop()) setOpen(false);
    });
    DESKTOP.addEventListener("change", applyLayout);

    if (window.visualViewport) {
        const onVV = () => {
            if (!chat.open || isDesktop()) return;
            syncViewport();
            if (nearBottom()) scrollToBottom(false);
        };
        window.visualViewport.addEventListener("resize", onVV);
        window.visualViewport.addEventListener("scroll", onVV);
    }

    // ---------------------------------------------------------------------
    // Messages
    // ---------------------------------------------------------------------

    function renderEmpty() {
        if (!messages.children.length) {
            messages.append(h("div", { class: "chat-empty" }, "No messages yet. Say hi 👋"));
        }
    }

    function clearMessages() {
        messages.replaceChildren();
        chat.ids.clear();
        chat.lastSender = null;
        chat.lastTime = 0;
        jump.hidden = true;
    }

    function addMessage(msg, { history = false } = {}) {
        if (!msg || typeof msg !== "object") return;
        const id = String(msg.id || "");
        if (id && chat.ids.has(id)) return;
        const text = cleanText(msg.text);
        if (!text) return;
        if (id) chat.ids.add(id);

        messages.querySelector(".chat-empty")?.remove();
        const stick = nearBottom();
        let node;

        if (msg.type === "system") {
            node = h("div", { class: "msg-system" }, text);
            chat.lastSender = null;
        } else if (msg.type === "announcement") {
            node = h("div", { class: "msg-announce" }, "📣 " + text);
            chat.lastSender = null;
        } else {
            const own = isOwn(msg);
            const senderKey = String(msg.playerId || msg.socketId || msg.name);
            const ts = Number(msg.timestamp) || Date.now();
            const continued = chat.lastSender === senderKey && ts - chat.lastTime < 120000;
            chat.lastSender = senderKey;
            chat.lastTime = ts;

            node = h(
                "div",
                { class: `msg${own ? " own" : ""}${continued ? " cont" : ""}` },
                h("img", { src: avatarSrc(msg.avatar), alt: "", loading: "lazy" }),
                h(
                    "div",
                    { class: "msg-content" },
                    h(
                        "div",
                        { class: "msg-meta" },
                        h("span", { class: "msg-name" }, own ? "You" : cleanText(msg.name) || "Player"),
                        h("time", { class: "msg-time", datetime: new Date(ts).toISOString() }, timeLabel(ts))
                    ),
                    h("div", { class: "msg-bubble" }, text)
                )
            );
            if (!history && !own && !chat.open) {
                setUnread(chat.unread + 1);
                fab.classList.remove("bump");
                void fab.offsetWidth;
                fab.classList.add("bump");
            }
            if (own) {
                scrollToBottomSoon();
            }
        }

        messages.append(node);
        // Keep the DOM light in long sessions.
        while (messages.children.length > 200) messages.firstElementChild.remove();

        if (history) return;
        if (stick || !chat.open) scrollToBottomSoon();
        else jump.hidden = false;
    }

    function scrollToBottomSoon() {
        requestAnimationFrame(() => scrollToBottom(chat.open));
    }

    messages.addEventListener(
        "scroll",
        () => {
            if (nearBottom()) jump.hidden = true;
        },
        { passive: true }
    );
    jump.addEventListener("click", () => scrollToBottom(true));

    // ---------------------------------------------------------------------
    // Typing indicators
    // ---------------------------------------------------------------------

    function renderTyping() {
        const names = [...chat.typing.values()].map((t) => t.name);
        typingEl.textContent =
            names.length === 0
                ? ""
                : names.length === 1
                    ? `${names[0]} is typing…`
                    : names.length === 2
                        ? `${names[0]} and ${names[1]} are typing…`
                        : `${names.length} people are typing…`;
    }

    function onTyping({ playerId, socketId, name, isTyping } = {}) {
        const key = String(playerId || socketId || "");
        if (!key || (state.account?.accountId && key === String(state.account.accountId))) return;
        const existing = chat.typing.get(key);
        if (existing) clearTimeout(existing.timer);
        if (!isTyping) chat.typing.delete(key);
        else chat.typing.set(key, { name: cleanText(name) || "Someone", timer: setTimeout(() => onTyping({ playerId: key, isTyping: false }), 5000) });
        renderTyping();
    }

    function startLocalTyping() {
        if (!chat.inRoom || !socket.connected) return;
        if (!chat.typingActive) {
            chat.typingActive = true;
            socket.emit("chat:typing:start");
        }
        clearTimeout(chat.typingTimer);
        chat.typingTimer = setTimeout(stopLocalTyping, 1500);
    }

    function stopLocalTyping() {
        clearTimeout(chat.typingTimer);
        if (!chat.typingActive) return;
        chat.typingActive = false;
        if (socket.connected) socket.emit("chat:typing:stop");
    }

    // ---------------------------------------------------------------------
    // Sending
    // ---------------------------------------------------------------------

    function send() {
        const text = cleanText(input.value);
        if (!text || chat.sending) return;
        if (!chat.inRoom) return showError("Join a party to chat.");
        if (!socket.connected) return showError("Reconnecting… try again in a sec.");

        chat.sending = true;
        updateComposer();
        showError("");

        const timeout = setTimeout(() => {
            if (!chat.sending) return;
            chat.sending = false;
            showError("Message didn't go through. Try again.");
            updateComposer();
        }, 8000);

        socket.emit("chat:send", { message: text }, (res) => {
            clearTimeout(timeout);
            chat.sending = false;
            if (!res || res.ok !== true) {
                showError(res?.error || "Message didn't go through.");
                updateComposer();
                return;
            }
            input.value = "";
            autosize();
            updateComposer();
            stopLocalTyping();
            // Keep the keyboard up on phones so rapid-fire chatting works.
            input.focus({ preventScroll: true });
        });
    }

    form.addEventListener("submit", (e) => {
        e.preventDefault();
        send();
    });

    input.addEventListener("input", () => {
        autosize();
        updateComposer();
        if (cleanText(input.value)) startLocalTyping();
        else stopLocalTyping();
    });

    input.addEventListener("keydown", (e) => {
        if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
            // On touch keyboards Enter inserts a newline unless it's the "send" key; treat it as send everywhere.
            e.preventDefault();
            send();
        }
    });

    input.addEventListener("blur", stopLocalTyping);

    // ---------------------------------------------------------------------
    // Room lifecycle + socket
    // ---------------------------------------------------------------------

    function enterRoom(code) {
        const changed = roomLabel.textContent !== code;
        chat.inRoom = true;
        roomLabel.textContent = code || "";
        if (changed) {
            clearMessages();
            setUnread(0);
        }
        input.disabled = false;
        setStatus("");
        updateComposer();
        applyLayout();
        if (socket.connected) socket.emit("chat:history:request");
    }

    function leaveRoom() {
        chat.inRoom = false;
        stopLocalTyping();
        setOpen(false);
        fab.hidden = true;
        clearMessages();
        chat.typing.forEach((t) => clearTimeout(t.timer));
        chat.typing.clear();
        renderTyping();
        setUnread(0);
        roomLabel.textContent = "";
        input.value = "";
        autosize();
        updateComposer();
    }

    bus.addEventListener("room:enter", (e) => enterRoom(e.detail?.code));
    bus.addEventListener("room:leave", leaveRoom);

    socket.on("chat:history", ({ messages: list } = {}) => {
        if (!chat.inRoom) return;
        clearMessages();
        (Array.isArray(list) ? list : [])
            .slice()
            .sort((a, b) => (Number(a.timestamp) || 0) - (Number(b.timestamp) || 0))
            .forEach((m) => addMessage(m, { history: true }));
        renderEmpty();
        requestAnimationFrame(() => scrollToBottom(false));
    });

    socket.on("chat:message", (msg) => {
        if (chat.inRoom) addMessage(msg);
    });

    socket.on("chat:typing", onTyping);

    socket.on("chat:error", ({ message } = {}) => {
        chat.sending = false;
        showError(message || "Chat error.");
        updateComposer();
    });

    socket.on("chat:cleared", () => {
        clearMessages();
        renderEmpty();
    });

    let wasDisconnected = false;

    socket.on("disconnect", () => {
        wasDisconnected = true;
        chat.sending = false;
        chat.typingActive = false;
        if (chat.inRoom) setStatus("Reconnecting to chat…");
        updateComposer();
    });

    socket.on("connect", () => {
        updateComposer();
    });

    // History is (re)requested once the server confirms we're in the room.
    socket.on("reconnectedToRoom", () => {
        if (chat.inRoom && wasDisconnected) {
            wasDisconnected = false;
            setStatus("Back online!", true);
            setTimeout(() => setStatus(""), 1500);
        }
    });

    // Initial state
    renderEmpty();
    updateComposer();
    autosize();
    panel.inert = !isDesktop();
})();
