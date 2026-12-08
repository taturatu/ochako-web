// Kahoot-style live quiz — Cloudflare Worker + Durable Object rooms
// 自作部分: サーバー全体（ルーム管理・採点・進行）とフロント(index.html)すべて自作
let HTML_CACHE = null;

const json = (obj, status = 200) => new Response(JSON.stringify(obj), {
  status, headers: { "content-type": "application/json; charset=utf-8", "access-control-allow-origin": "*", "access-control-allow-headers": "content-type", "access-control-allow-methods": "GET,POST,OPTIONS" }
});

export class RoomDO {
  constructor(state, env) { this.state = state; this.env = env; }
  async load() { return (await this.state.storage.get("room")) || null; }
  async save(room) { await this.state.storage.put("room", room); }

  // 時間切れなら自動で reveal に進める
  async tick(room) {
    if (room && room.phase === "question" && Date.now() >= room.endsAt) {
      room.phase = "reveal"; await this.save(room);
    }
    return room;
  }

  publicState(room, who) {
    const q = room.quiz.questions[room.qIndex] || null;
    const players = Object.values(room.players).map(p => ({
      id: p.id, name: p.name, score: p.score, streak: p.streak,
      answered: room.qIndex >= 0 && !!p.answers[room.qIndex],
      lastCorrect: room.qIndex >= 0 && p.answers[room.qIndex] ? p.answers[room.qIndex].correct : null,
      lastPoints: room.qIndex >= 0 && p.answers[room.qIndex] ? p.answers[room.qIndex].points : null,
    })).sort((a, b) => b.score - a.score);
    let question = null;
    if (q && ["countdown", "question", "reveal"].includes(room.phase)) {
      question = { text: q.text, choices: q.choices, time: q.time, media: q.media || "" };
      if (room.phase === "reveal") question.correct = q.correct;
    }
    let counts = null;
    if (room.phase === "reveal" && q) {
      counts = [0, 0, 0, 0];
      for (const p of Object.values(room.players)) { const a = p.answers[room.qIndex]; if (a) counts[a.choice]++; }
    }
    const me = who && room.players[who] ? {
      id: who, name: room.players[who].name, score: room.players[who].score, streak: room.players[who].streak,
      myAnswer: room.qIndex >= 0 && room.players[who].answers[room.qIndex] ? room.players[who].answers[room.qIndex] : null,
      rank: players.findIndex(p => p.id === who) + 1,
    } : null;
    return {
      pin: room.pin, phase: room.phase, qIndex: room.qIndex, totalQ: room.quiz.questions.length,
      quizTitle: room.quiz.title, question, counts, players, me,
      endsAt: room.endsAt, startedAt: room.startedAt, countdownEndsAt: room.countdownEndsAt,
      answeredCount: q ? Object.values(room.players).filter(p => p.answers[room.qIndex]).length : 0,
      playerCount: Object.keys(room.players).length, createdAt: room.createdAt,
    };
  }

  async fetch(request) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/^\/api\/rooms\/\d+/, "");
    let body = {};
    if (request.method === "POST") { try { body = await request.json(); } catch { } }
    let room = await this.load();

    if (path === "/create" && request.method === "POST") {
      if (room && room.phase !== "ended") return json({ error: "exists" }, 409);
      if (!body.quiz || !Array.isArray(body.quiz.questions) || !body.quiz.questions.length) return json({ error: "quiz required" }, 400);
      room = {
        pin: url.pathname.split("/")[3], quiz: body.quiz, hostSecret: body.hostSecret,
        phase: "lobby", qIndex: -1, players: {}, createdAt: Date.now(),
        endsAt: 0, startedAt: 0, countdownEndsAt: 0,
      };
      await this.save(room);
      return json({ ok: true, pin: room.pin });
    }
    if (!room) return json({ error: "room not found" }, 404);
    room = await this.tick(room);

    if (path === "/join" && request.method === "POST") {
      const name = String(body.name || "").trim().slice(0, 16);
      if (!name) return json({ error: "name required" }, 400);
      if (room.phase !== "lobby") return json({ error: "game already started" }, 400);
      if (Object.values(room.players).some(p => p.name === name)) return json({ error: "その名前は使われてる" }, 400);
      if (Object.keys(room.players).length >= 60) return json({ error: "満員" }, 400);
      const id = Math.random().toString(36).slice(2) + Date.now().toString(36);
      room.players[id] = { id, name, score: 0, streak: 0, answers: {} };
      await this.save(room);
      return json({ ok: true, playerId: id, pin: room.pin });
    }

    if (path === "/state" && request.method === "GET") {
      const pid = url.searchParams.get("pid") || "";
      const host = url.searchParams.get("host") || "";
      if (host && host !== room.hostSecret) return json({ error: "bad host" }, 403);
      return json(this.publicState(room, pid || null));
    }

    if (path === "/answer" && request.method === "POST") {
      const p = room.players[body.playerId];
      if (!p) return json({ error: "no player" }, 404);
      if (room.phase !== "question") return json({ error: "not answering phase" }, 400);
      if (p.answers[room.qIndex]) return json({ error: "already answered" }, 400);
      const q = room.quiz.questions[room.qIndex];
      const now = Date.now();
      if (now > room.endsAt) return json({ error: "time up" }, 400);
      const choice = Number(body.choice);
      const correct = choice === q.correct;
      const remainRatio = Math.max(0, (room.endsAt - now) / (q.time * 1000));
      let points = 0;
      if (correct) {
        p.streak += 1;
        points = Math.round(500 + 500 * remainRatio) + Math.min(Math.max(p.streak - 1, 0), 5) * 100;
        p.score += points;
      } else p.streak = 0;
      p.answers[room.qIndex] = { choice, correct, points, at: now };
      // 全員回答したら即 reveal
      const all = Object.values(room.players).every(x => x.answers[room.qIndex]);
      if (all && Object.keys(room.players).length > 0) room.phase = "reveal";
      await this.save(room);
      return json({ ok: true, correct, points });
    }

    if (path === "/host" && request.method === "POST") {
      if (body.hostSecret !== room.hostSecret) return json({ error: "bad host" }, 403);
      const act = body.action;
      const now = Date.now();
      if (act === "start") {
        if (room.phase !== "lobby") return json({ error: "not lobby" }, 400);
        room.qIndex = 0; room.phase = "countdown"; room.countdownEndsAt = now + 4000;
      } else if (act === "beginQuestion") {
        if (room.phase !== "countdown") return json({ error: "not countdown" }, 400);
        const q = room.quiz.questions[room.qIndex];
        room.phase = "question"; room.startedAt = now; room.endsAt = now + q.time * 1000;
      } else if (act === "reveal") {
        if (room.phase === "question") room.phase = "reveal";
      } else if (act === "leaderboard") {
        if (room.phase === "reveal") room.phase = room.qIndex >= room.quiz.questions.length - 1 ? "podium" : "leaderboard";
      } else if (act === "next") {
        if (room.phase !== "leaderboard") return json({ error: "not leaderboard" }, 400);
        room.qIndex += 1; room.phase = "countdown"; room.countdownEndsAt = now + 4000;
      } else if (act === "end") {
        room.phase = "podium";
      } else if (act === "kick") {
        delete room.players[body.playerId];
      } else if (act === "close") {
        room.phase = "ended";
      } else return json({ error: "unknown action" }, 400);
      await this.save(room);
      room = await this.tick(room);
      return json(this.publicState(room, null));
    }
    return json({ error: "not found" }, 404);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return json({});
    if (url.pathname === "/" || url.pathname === "/index.html") {
      if (!HTML_CACHE) HTML_CACHE = await env.STORE.get("html_full");
      return new Response(HTML_CACHE || "loading", { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" } });
    }
    if (url.pathname === "/api/health") return json({ ok: true, service: "kahoot-live" });
    if (url.pathname === "/api/rooms" && request.method === "POST") {
      let body = {}; try { body = await request.json(); } catch { }
      for (let i = 0; i < 6; i++) {
        const pin = String(Math.floor(100000 + Math.random() * 900000));
        const stub = env.ROOMS.get(env.ROOMS.idFromName(pin));
        const r = await stub.fetch(new Request(`https://do/api/rooms/${pin}/create`, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } }));
        if (r.status === 201 || r.ok) return json({ pin });
      }
      return json({ error: "try again" }, 503);
    }
    const m = url.pathname.match(/^\/api\/rooms\/(\d{6})(\/.*)?$/);
    if (m) {
      const stub = env.ROOMS.get(env.ROOMS.idFromName(m[1]));
      return stub.fetch(request);
    }
    return new Response("not found", { status: 404 });
  }
};
