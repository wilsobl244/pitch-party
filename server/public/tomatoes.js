/*
    Lumpia Fart — tomato throwing 🍅
    During interviews, everyone except the person on stage can throw tomatoes
    at the résumé. Tap/click the résumé to aim, or hit the tomato button for a
    random spot. Everyone in the room sees each throw fly in and splat.
    The server enforces the cooldown; the button just shows it.
*/
(() => {
    "use strict";

    const LF = window.LF;
    if (!LF) return;
    const { socket, state, h } = LF;

    const DEFAULT_COOLDOWN_MS = 4000;
    const SPLAT_VISIBLE_MS = 1400; // how long the splat sits before it starts to fade
    const SPLAT_FADE_MS = 700;
    const MAX_SPLATS = 14;
    const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)");

    // Preload so the first throw doesn't flash in.
    ["tomato1", "tomatoThrown", "tomatoSplat"].forEach((n) => {
        const img = new Image();
        img.src = `/images/${n}.webp`;
    });

    let cooldownUntil = 0;
    let cooldownTotal = DEFAULT_COOLDOWN_MS;
    let cooldownRaf = null;
    let hintShown = false;

    // -------------------------------------------------------------------
    // Button
    // -------------------------------------------------------------------

    const ring = h("span", { class: "tomato-ring", "aria-hidden": "true" });
    const label = h("span", { class: "tomato-label" }, "Throw");
    const button = h(
        "button",
        { class: "tomato-fab", type: "button", "aria-label": "Throw a tomato", hidden: true },
        ring,
        h("img", { src: "/images/tomato1.webp", alt: "", class: "tomato-fab-img", draggable: "false" }),
        label
    );
    const hint = h("div", { class: "tomato-hint", role: "status", hidden: true }, "🍅 Tap the résumé to aim a tomato!");
    document.body.append(button, hint);

    const layer = h("div", { class: "tomato-layer", "aria-hidden": "true" });
    document.body.append(layer);

    function canThrow() {
        const g = state.game;
        return !!(
            state.screen === "room" &&
            g &&
            g.phase === "reveal" &&
            g.currentCandidateId &&
            g.myId !== g.currentCandidateId &&
            !g.matchOver
        );
    }

    function onCooldown() {
        return Date.now() < cooldownUntil;
    }

    function refresh() {
        const show = canThrow();
        button.hidden = !show;
        document.body.classList.toggle("tomato-time", show);
        button.disabled = !socket.connected || onCooldown();
        if (show && !hintShown) {
            hintShown = true;
            hint.hidden = false;
            setTimeout(() => (hint.hidden = true), 3500);
        }
        if (!show) hint.hidden = true;
    }

    function tickCooldown() {
        const left = cooldownUntil - Date.now();
        if (left <= 0) {
            cooldownRaf = null;
            ring.style.setProperty("--p", "0");
            label.textContent = "Throw";
            button.classList.remove("cooling");
            refresh();
            return;
        }
        ring.style.setProperty("--p", String(left / cooldownTotal));
        label.textContent = `${Math.ceil(left / 1000)}s`;
        cooldownRaf = requestAnimationFrame(tickCooldown);
    }

    function startCooldown(ms) {
        cooldownTotal = Math.max(ms, 1);
        cooldownUntil = Date.now() + ms;
        button.classList.add("cooling");
        button.disabled = true;
        if (!cooldownRaf) cooldownRaf = requestAnimationFrame(tickCooldown);
    }

    // -------------------------------------------------------------------
    // Throwing
    // -------------------------------------------------------------------

    let pendingOrigin = null;

    function throwAt(x, y, origin) {
        if (!canThrow()) return;
        if (onCooldown()) {
            button.classList.remove("nope");
            void button.offsetWidth;
            button.classList.add("nope");
            return;
        }
        // Optimistic cooldown so double-taps don't fire twice; the server confirms.
        startCooldown(DEFAULT_COOLDOWN_MS);
        pendingOrigin = origin || null;
        socket.emit("throwTomato", { x, y });
        hint.hidden = true;
    }

    button.addEventListener("click", () => {
        throwAt(0.2 + Math.random() * 0.6, 0.2 + Math.random() * 0.6, button.getBoundingClientRect());
    });

    // Tap/click on the résumé to aim.
    document.addEventListener("click", (e) => {
        const resume = e.target.closest?.("#phaseBody .resume");
        if (!resume || !canThrow()) return;
        const r = resume.getBoundingClientRect();
        const x = (e.clientX - r.left) / r.width;
        const y = (e.clientY - r.top) / r.height;
        throwAt(x, y, { left: e.clientX, top: window.innerHeight, width: 0, height: 0, fromTap: true });
    });

    // -------------------------------------------------------------------
    // Animation
    // -------------------------------------------------------------------

    function currentResume() {
        return document.querySelector("#phaseBody .resume");
    }

    function landingPoint(t) {
        const resume = currentResume();
        if (!resume) return null;
        const r = resume.getBoundingClientRect();
        return {
            resume,
            // viewport coords (for the flight) and page coords (for the splat)
            vx: r.left + r.width * t.x,
            vy: r.top + r.height * t.y,
            px: r.left + window.scrollX + r.width * t.x,
            py: r.top + window.scrollY + r.height * t.y,
            size: Math.max(70, Math.min(150, r.width * 0.3))
        };
    }

    function flightStart(t, own) {
        if (own && pendingOrigin) {
            const o = pendingOrigin;
            pendingOrigin = null;
            return { x: o.left + o.width / 2, y: o.fromTap ? window.innerHeight + 40 : o.top + o.height / 2 };
        }
        // Someone else's tomato: comes in from a random spot off the bottom/sides.
        const side = Math.random();
        if (side < 0.33) return { x: -60, y: window.innerHeight * (0.5 + Math.random() * 0.5) };
        if (side < 0.66) return { x: window.innerWidth + 60, y: window.innerHeight * (0.5 + Math.random() * 0.5) };
        return { x: window.innerWidth * Math.random(), y: window.innerHeight + 60 };
    }

    function splat(t, land) {
        while (layer.children.length >= MAX_SPLATS) layer.firstElementChild.remove();

        const size = land.size;
        const node = h(
            "div",
            {
                class: "tomato-splat",
                style: `left:${land.px}px;top:${land.py}px;width:${size}px;--rot:${t.spin}deg`
            },
            h("img", { src: "/images/tomatoSplat.webp", alt: "", draggable: "false" }),

        );
        layer.append(node);

        // Wobble the résumé on impact.
        if (!reduceMotion.matches) {
            land.resume.classList.remove("tomato-hit");
            void land.resume.offsetWidth;
            land.resume.classList.add("tomato-hit");
        }
        // A little buzz for the person getting pelted (Android).
        if (state.game?.myId === t.targetId && navigator.vibrate) {
            try {
                navigator.vibrate(40);
            } catch {
                /* ignore */
            }
        }

        setTimeout(() => node.classList.add("fading"), SPLAT_VISIBLE_MS);
        setTimeout(() => node.remove(), SPLAT_VISIBLE_MS + SPLAT_FADE_MS);
    }

    function animateThrow(t) {
        const own = !!pendingOrigin;
        const land = landingPoint(t);
        if (!land) return;

        if (reduceMotion.matches || document.hidden) {
            splat(t, land);
            return;
        }

        const start = flightStart(t, own);
        const proj = h("img", { class: "tomato-flying", src: "/images/tomatoThrown.webp", alt: "", draggable: "false" });
        document.body.append(proj);

        const dx = land.vx - start.x;
        const dy = land.vy - start.y;
        const arc = -Math.min(220, Math.abs(dx) * 0.35 + 90); // lob it upward a bit
        const facing = dx < 0 ? -1 : 1; // the thrown art points right; flip when flying left
        const dur = 460;

        const anim = proj.animate(
            [
                { transform: `translate(${start.x}px, ${start.y}px) translate(-50%, -50%) scale(${facing * 0.9}, 0.9) rotate(0deg)` },
                {
                    transform: `translate(${start.x + dx * 0.55}px, ${start.y + dy * 0.55 + arc}px) translate(-50%, -50%) scale(${facing * 0.75}, 0.75) rotate(${facing * 200}deg)`,
                    offset: 0.55
                },
                { transform: `translate(${land.vx}px, ${land.vy}px) translate(-50%, -50%) scale(${facing * 0.55}, 0.55) rotate(${facing * 360}deg)` }
            ],
            { duration: dur, easing: "cubic-bezier(.35,.1,.6,1)" }
        );

        anim.onfinish = () => {
            proj.remove();
            // Recompute in case the page scrolled during the flight.
            const finalLand = landingPoint(t);
            if (finalLand) splat(t, finalLand);
        };
        anim.oncancel = () => proj.remove();
    }

    // -------------------------------------------------------------------
    // Socket
    // -------------------------------------------------------------------

    socket.on("tomatoThrown", (t) => {
        if (!t || !state.game) return;
        
        if (state.game.currentCandidateId !== t.targetId) return; // stage moved on
        animateThrow(t);
    });

    socket.on("tomatoCooldown", ({ ms } = {}) => {
        pendingOrigin = null; if (ms > 0) startCooldown(ms);
    });

    // Re-check visibility whenever the game moves along (runs after app.js renders).
    socket.on("gameState", () => requestAnimationFrame(refresh));
    socket.on("returnedToLobby", refresh);
    socket.on("leftRoom", () => {
        layer.replaceChildren();
        refresh();
    });
    socket.on("connect", refresh);
    socket.on("disconnect", refresh);
    LF.bus.addEventListener("room:leave", () => {
        layer.replaceChildren();
        refresh();
    });
})();
