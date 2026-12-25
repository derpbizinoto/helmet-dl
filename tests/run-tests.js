// tests/run-tests.js — Helmet DL
// Testes automáticos das partes que não dependem do Premiere nem da internet.
// Como rodar (na pasta do repositório):   node tests\run-tests.js
//
// Carrega os arquivos do painel do mesmo jeito que o Premiere carrega (scripts
// soltos, sem módulos), dentro de um "vm" do Node. O que depende do Premiere de
// verdade é testado à mão (roteiro: git show dd621c3:TESTES.md).

"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const vm = require("vm");
const { EventEmitter } = require("events");
const { PassThrough } = require("stream");
const mock = require("./premiere-mock.js");

const ROOT = path.join(__dirname, "..");
const EXT = path.join(ROOT, "premiere-helmet-dl");
const JS = path.join(EXT, "client", "js");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "helmet-dl-tests-"));

let passed = 0, failed = 0;
const queue = [];
function test(name, fn) { queue.push([name, fn]); }
function eq(actual, expected, what) {
    const a = JSON.stringify(actual), e = JSON.stringify(expected);
    if (a !== e) throw new Error((what ? what + ": " : "") + "esperava " + e + ", veio " + a);
}
function ok(cond, what) { if (!cond) throw new Error(what || "condição falsa"); }

// --- carrega config, tools e downloader (APPDATA temporário: nada toca o real) ---
process.env.APPDATA = path.join(TMP, "appdata");
const ctx = { require, process, Buffer, console, setTimeout, clearTimeout, Promise, URL };
vm.createContext(ctx);
["config.js", "i18n.js", "tools.js", "downloader.js"].forEach((f) =>
    vm.runInContext(fs.readFileSync(path.join(JS, f), "utf8"), ctx, { filename: f }));
const T = ctx.HDLTools, D = ctx.HDLDownloader, I = ctx.HDLI18n;
// os testes de mensagens conferem o texto em português; os de idioma trocam quando precisam
I.setLang("pt");

// preview.js só precisa do HDLUi para a parte de URLs
const pctx = { HDL_CONFIG: ctx.HDL_CONFIG, HDLI18n: I, HDLUi: { els: {} }, URL, setTimeout, clearTimeout };
vm.createContext(pctx);
vm.runInContext(fs.readFileSync(path.join(JS, "preview.js"), "utf8"), pctx, { filename: "preview.js" });
const P = pctx.HDLPreview;

// ---------------------------------------------------------------------------------
// Nomes de arquivo

test("safeName: título com emoji, acentos e barras", () => {
    eq(D.safeName("Ação / Reação: \"teste\" 🎬 <1|2>?*"), "Ação _ Reação_ _teste_ 🎬 _1_2___");
});
test("safeName: sem pontos/espaços no fim, nem '..'", () => {
    eq(D.safeName("nome final... "), "nome final");
    eq(D.safeName("a..b"), "a.b");
});
test("safeName: nomes reservados do Windows ganham '_'", () => {
    eq(D.safeName("CON"), "_CON");
    eq(D.safeName("com1.mp4"), "_com1.mp4");
    eq(D.safeName("console"), "console");
});
test("safeName: vazio vira 'download'", () => {
    eq(D.safeName(""), "download");
    eq(D.safeName("..."), "download");
});
test("safeName: corta pelo tamanho em bytes sem quebrar emoji", () => {
    const s = D.safeName("🎬".repeat(100), 10);   // cada 🎬 tem 4 bytes
    eq(s, "🎬🎬");
    ok(Buffer.byteLength(D.safeName("á".repeat(300)), "utf8") <= 180, "passou de 180 bytes");
});

test("isInside: só aceita o que está dentro da pasta", () => {
    const dir = path.join(TMP, "Projeto", "Helmet DL");
    ok(D.isInside(dir, path.join(dir, "video.mp4")), "arquivo dentro");
    ok(D.isInside(dir, path.join(dir, "sub", "video.mp4")), "subpasta");
    ok(!D.isInside(dir, path.join(dir, "..", "fora.mp4")), "com ..");
    ok(!D.isInside(dir, dir + " 2" + path.sep + "x.mp4"), "pasta vizinha com nome parecido");
    ok(!D.isInside(dir, dir), "a própria pasta");
    ok(!D.isInside(dir, path.join(TMP, "outro.mp4")), "outra pasta");
});

test("uniquePath: nunca grava por cima (sufixo (2), (3)…)", () => {
    const dir = path.join(TMP, "Pasta com espaço e acentuação ção 🎬");
    fs.mkdirSync(dir, { recursive: true });
    const p = path.join(dir, "vídeo.mp4");
    eq(D.uniquePath(p), p, "livre");
    fs.writeFileSync(p, "x");
    eq(D.uniquePath(p), path.join(dir, "vídeo (2).mp4"));
    fs.writeFileSync(path.join(dir, "vídeo (2).mp4"), "x");
    eq(D.uniquePath(p), path.join(dir, "vídeo (3).mp4"));
});

test("reencodeOutput: nome limpo e único ao lado do original", () => {
    const dir = path.join(TMP, "reenc");
    fs.mkdirSync(dir, { recursive: true });
    const src = path.join(dir, "Clipe [abc].webm");
    const out1 = D.reencodeOutput(src, "h264");
    eq(path.dirname(out1), dir);
    fs.writeFileSync(out1, "x");
    const out2 = D.reencodeOutput(src, "h264");
    ok(out2 !== out1 && /\(2\)\.\w+$/.test(out2), "segundo reencode deveria ganhar (2): " + out2);
});

// ---------------------------------------------------------------------------------
// Limpeza das sobras (queue.js, carregado com uma tela falsa)

const store = {};
const fakeStorage = {
    getItem: (k) => (k in store ? store[k] : null),
    setItem: (k, v) => { store[k] = String(v); },
    removeItem: (k) => { delete store[k]; }
};
const panelLog = [];
const qctx = { HDL_CONFIG: ctx.HDL_CONFIG, HDLI18n: I, HDLUi: { els: {}, hasNode: true, appendLog: (l) => panelLog.push(l) },
    HDLLog: ctx.HDLLog, HDLDownloader: D, require, setTimeout, clearTimeout, Date, localStorage: fakeStorage };
vm.createContext(qctx);
vm.runInContext(fs.readFileSync(path.join(JS, "queue.js"), "utf8"), qctx, { filename: "queue.js" });
const Q = qctx.HDLQueue;

function leftoversDir(name) {
    const dir = path.join(TMP, name, "Helmet DL");
    fs.mkdirSync(dir, { recursive: true });
    const touch = (n) => { fs.writeFileSync(path.join(dir, n), "x"); return path.join(dir, n); };
    return { dir, touch };
}

test("limpeza: Reencode cancelado apaga o original (.mkv) e os .part", () => {
    const { dir, touch } = leftoversDir("Limpeza Ação 🎬");
    const since = Date.now();
    const mkv = touch("Vídeo [abc].mkv");
    touch("Vídeo [abc].f137.mp4.part");
    touch("Vídeo [abc].f251.webm.part-Frag3");
    const outros = touch("Outro vídeo [xyz].mp4");           // arquivo de outro download
    const antiga = touch("antiga.part");                     // sobra de antes deste download
    fs.utimesSync(antiga, new Date(since - 60000), new Date(since - 60000));
    const fora = path.join(TMP, "Limpeza Ação 🎬", "fora.mkv"); // fora da pasta Helmet DL
    fs.writeFileSync(fora, "x");
    Q._removeLeftovers(dir, since, {
        created: [path.join(dir, "Vídeo [abc].f137.mp4")],
        downloaded: [mkv], intermediates: [mkv, fora]
    }, true);
    eq(fs.readdirSync(dir).sort(), ["Outro vídeo [xyz].mp4", "antiga.part"]);
    ok(fs.existsSync(outros) && fs.existsSync(fora), "apagou o que não devia");
});
test("limpeza: playlist cancelada apaga os vídeos já prontos, menos os que já existiam", () => {
    const { dir, touch } = leftoversDir("Playlist Ação");
    const since = Date.now() - 1000;
    const novo1 = touch("01 - Primeiro [a].mp4");
    const novo2 = touch("02 - Segundo [b].mp4");
    const antigo = touch("03 - Antigo [c].mp4");              // gravado antes deste download
    fs.utimesSync(antigo, new Date(since - 86400000), new Date(since - 86400000));
    const jaTinha = touch("04 - Já tinha [d].mp4");           // "has already been downloaded"
    touch("05 - Quinto [e].f137.mp4.part");
    Q._removeLeftovers(dir, since, {
        created: [], downloaded: [], intermediates: [],
        finished: [novo1, novo2, antigo, jaTinha], existing: [jaTinha]
    }, false);
    eq(fs.readdirSync(dir).sort(), ["03 - Antigo [c].mp4", "04 - Já tinha [d].mp4"]);
});
test("limpeza: arquivo que já existia antes (ou fora do Reencode) fica", () => {
    const { dir, touch } = leftoversDir("Limpeza 2");
    const mkv = touch("Vídeo [abc].mkv");
    touch("Vídeo [abc].f137.mp4.part");
    Q._removeLeftovers(dir, Date.now() - 1000, {
        created: [path.join(dir, "Vídeo [abc].f137.mp4")], downloaded: [mkv], intermediates: []
    }, false);
    eq(fs.readdirSync(dir), ["Vídeo [abc].mkv"]);
});

test("limpeza: painel fechado no meio → sobras apagadas na próxima abertura", async () => {
    const { dir, touch } = leftoversDir("Fechou Ação");
    const since = Date.now() - 1000;
    const mkv = touch("Vídeo [abc].mkv");
    touch("Vídeo [abc] [H.264].mp4");                         // reencode pela metade
    touch("Outro [abc].f137.mp4.part");
    touch("Outro [abc].f251.webm.part");
    touch("Já estava [xyz].mp4");
    Q._savePending({ outDir: dir, startedAt: since, created: [], downloaded: [mkv],
        intermediates: [mkv], tempOutputs: [path.join(dir, "Vídeo [abc] [H.264].mp4")] });
    ok(store[ctx.HDL_CONFIG.PENDING_CLEANUP_KEY], "anotação gravada");
    Q.cleanupLastSession();
    await new Promise((r) => setTimeout(r, ctx.HDL_CONFIG.CLEANUP_DELAY_MS + 300));
    eq(fs.readdirSync(dir), ["Já estava [xyz].mp4"]);
    ok(!store[ctx.HDL_CONFIG.PENDING_CLEANUP_KEY], "anotação apagada");
    ok(panelLog.some((l) => /sobras do download interrompido/.test(l)), "aviso no Log");
});
test("limpeza: anotação adulterada (pasta que não é 'Helmet DL') é ignorada", async () => {
    const dir = path.join(TMP, "Outra Pasta");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "importante.part"), "x");
    store[ctx.HDL_CONFIG.PENDING_CLEANUP_KEY] = JSON.stringify({ outDir: dir, since: 0, intermediates: [] });
    Q.cleanupLastSession();
    await new Promise((r) => setTimeout(r, ctx.HDL_CONFIG.CLEANUP_DELAY_MS + 300));
    ok(fs.existsSync(path.join(dir, "importante.part")), "apagou fora da pasta Helmet DL");
    ok(!store[ctx.HDL_CONFIG.PENDING_CLEANUP_KEY], "anotação inválida descartada");
});

// ---------------------------------------------------------------------------------
// Links

test("normalizeUrl: aceita http/https e completa 'site.com/…'", () => {
    eq(P.normalizeUrl("https://www.youtube.com/watch?v=abc"), "https://www.youtube.com/watch?v=abc");
    eq(P.normalizeUrl("http://exemplo.com/v"), "http://exemplo.com/v");
    eq(P.normalizeUrl("youtu.be/abc"), "https://youtu.be/abc");
});
test("normalizeUrl: recusa outros esquemas e opções disfarçadas", () => {
    ["file:///C:/Windows/win.ini", "javascript:alert(1)", "data:text/html,x", "ftp://x.com/a",
        "-o", "--exec", "--exec=calc", "-x.com/a", "https://", "\\\\servidor\\pasta", "C:\\video.mp4", "texto qualquer"]
        .forEach((u) => eq(P.normalizeUrl(u), null, u));
});
test("parseUrls: separa válidos e inválidos", () => {
    const r = P.parseUrls("  https://a.com/1\nlixo  youtu.be/x --exec  ");
    eq(r.valid, ["https://a.com/1", "https://youtu.be/x"]);
    eq(r.invalid, ["lixo", "--exec"]);
});

// ---------------------------------------------------------------------------------
// Download das ferramentas

test("isAllowedUrl: só HTTPS do GitHub", () => {
    ok(T._isAllowedUrl("https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe"));
    ok(T._isAllowedUrl("https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest"));
    ok(T._isAllowedUrl("https://objects.githubusercontent.com/x"));
    ok(T._isAllowedUrl("https://release-assets.githubusercontent.com/x"));
    ["http://github.com/x", "https://github.com.evil.com/x", "https://evilgithub.com/x",
        "https://githubusercontent.com.evil.com/x", "file:///C:/x", "nada"]
        .forEach((u) => ok(!T._isAllowedUrl(u), "deveria recusar " + u));
});
test("expectedHash: lista de SHA-256 (yt-dlp / FFmpeg-Builds)", () => {
    const h1 = "a".repeat(64), h2 = "B".repeat(64);
    const text = h1 + "  yt-dlp\n" + h2 + " *yt-dlp.exe\n" + "c".repeat(64) + "  yt-dlp.exe.zip\n";
    eq(T._expectedHash(text, "yt-dlp.exe"), "b".repeat(64));
    eq(T._expectedHash(text, "outro.exe"), null);
});
test("expectedHash: arquivo de um pacote só (Deno, formato do Get-FileHash)", () => {
    const h = "0123456789ABCDEF".repeat(4);
    const text = "\r\nAlgorithm : SHA256\r\nHash      : " + h + "\r\nPath      : C:\\a\\deno.zip\r\n";
    eq(T._expectedHash(text, "deno-x86_64-pc-windows-msvc.zip", true), h.toLowerCase());
    eq(T._expectedHash(text, "deno.zip", false), null, "sem singleHash não aceita");
    eq(T._expectedHash(h + "\n" + h.replace("0", "1"), "x", true), null, "dois hashes: ambíguo");
});
test("config: toda ferramenta tem download e SHA-256 no GitHub", () => {
    Object.keys(ctx.HDL_CONFIG.TOOLS).forEach((k) => {
        const t = ctx.HDL_CONFIG.TOOLS[k];
        ok(T._isAllowedUrl(t.url), k + " url");
        ok(T._isAllowedUrl(t.sumsUrl), k + " sumsUrl");
    });
});
test("searchDirs: ignora entradas relativas do PATH", () => {
    const old = process.env.PATH;
    try {
        process.env.PATH = [".", "relativo\\pasta", "C:\\Windows\\System32"].join(path.delimiter);
        const dirs = T._searchDirs();
        ok(!dirs.some((d) => d === "." || d.indexOf("relativo") === 0), JSON.stringify(dirs));
        ok(dirs.indexOf("C:\\Windows\\System32") >= 0, "a absoluta fica");
    } finally {
        process.env.PATH = old;
    }
});

// ---------------------------------------------------------------------------------
// Argumentos do yt-dlp (sem rodar nada: o spawn é trocado por um falso)

function fakeSpawn(record) {
    return function (cmd, args) {
        record.push({ cmd, args });
        const child = new EventEmitter();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.kill = () => {};
        setTimeout(() => { child.stdout.end(); child.stderr.end(); child.emit("close", 1); }, 5);
        return child;
    };
}

test("download: '--' antes da URL e opções de segurança", () => {
    const calls = [];
    const realSpawn = T.spawnTool, realY = T.state.ytdlp;
    T.spawnTool = fakeSpawn(calls);
    T.state.ytdlp = { cmd: "yt-dlp.exe", base: [], version: "2025.12.01" };
    try {
        const opts = { content: "both", quality: "1080", mode: "remux", container: "mp4", cookies: "", playlist: false, trim: false };
        const h = D.download("https://exemplo.com/v?a=1&b=2", opts, path.join(TMP, "dl"), { onProgress() {}, onLog() {} });
        h.promise.catch(() => {});
        const a = calls[0].args;
        eq(a.slice(-2), ["--", "https://exemplo.com/v?a=1&b=2"], "fim dos argumentos");
        ["--ignore-config", "--windows-filenames", "--no-playlist"].forEach((x) => ok(a.indexOf(x) >= 0, "falta " + x));
        eq(a[a.indexOf("--encoding") + 1], "utf-8");
        eq(a[a.indexOf("-P") + 1], path.join(TMP, "dl"));
        const info = D.fetchInfo("https://exemplo.com/v", { cookies: "", playlist: false });
        info.promise.catch(() => {});
        eq(calls[1].args.slice(-2), ["--", "https://exemplo.com/v"], "prévia");
    } finally {
        T.spawnTool = realSpawn;
        T.state.ytdlp = realY;
    }
});
test("download: anota o que ficou pronto e o que já existia", async () => {
    const out = path.join(TMP, "prontos", "Helmet DL");
    fs.mkdirSync(out, { recursive: true });
    const a = path.join(out, "01 - A [a].mp4"), b = path.join(out, "02 - B [b].mp4");
    fs.writeFileSync(a, "x"); fs.writeFileSync(b, "x");
    const realSpawn = T.spawnTool, realY = T.state.ytdlp;
    T.state.ytdlp = { cmd: "yt-dlp.exe", base: [], version: "2025.12.01" };
    T.spawnTool = function (cmd, args) {
        const printFile = args[args.indexOf("--print-to-file") + 2];
        const child = new EventEmitter();
        child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => {};
        setTimeout(() => {
            child.stdout.write("[download] " + b + " has already been downloaded\n");
            fs.writeFileSync(printFile, a + "\n" + b + "\n" + path.join(TMP, "fora.mp4") + "\n");
            child.stdout.end(); child.stderr.end();
            setTimeout(() => child.emit("close", 1), 20);
        }, 5);
        return child;
    };
    try {
        const h = D.download("https://exemplo.com/playlist", { content: "both", quality: "best", mode: "original", playlist: true, cookies: "" },
            out, { onProgress() {}, onLog() {} });
        await h.promise.catch(() => {});
        eq(h.finished, [a, b], "prontos (só dentro da pasta)");
        eq(h.existing, [b], "já existia");
    } finally {
        T.spawnTool = realSpawn;
        T.state.ytdlp = realY;
    }
});
test("formatArgs: áudio em MP3", () => {
    eq(D._formatArgs({ content: "audio", audioFormat: "mp3" }), ["-f", "ba/b", "-x", "--audio-format", "mp3", "--audio-quality", "320K"]);
});
test("nome do arquivo: cada tipo e qualidade tem o seu", () => {
    const base = { content: "both", quality: "best", compat: true, mode: "original", audioFormat: "best" };
    const name = (over) => D.outputName(Object.assign({}, base, over));
    const names = [{}, { content: "video" }, { compat: false }, { content: "audio" }, { content: "audio", audioFormat: "mp3" },
        { content: "audio", audioFormat: "m4a" }].map(name);
    eq(new Set(names).size, names.length, "nomes repetidos: " + names.join(" | "));
    // a resolução vem do yt-dlp (a que foi mesmo baixada), não da opção escolhida
    [{}, { content: "video" }, { mode: "reencode" }].forEach((o) => ok(/%\(height\|\)s/.test(name(o)), name(o)));
    ok(!/height/.test(name({ content: "audio" })), "áudio não tem resolução");
    eq(name({ mode: "reencode", compat: false }), name({}), "no Reencode o codec original não importa");
});
// ffmpeg de mentira: grava o arquivo de saída (o último argumento)
async function withFakeFfmpeg(fn) {
    const realSpawn = T.spawnTool, realFf = T.state.ffmpeg;
    T.state.ffmpeg = { cmd: "ffmpeg", version: "7.1", dir: "" };
    T.spawnTool = (cmd, args) => {
        const child = new EventEmitter();
        child.stdout = new PassThrough(); child.stderr = new PassThrough();
        fs.writeFileSync(args[args.length - 1], "sem audio");
        setTimeout(() => child.emit("close", 0), 0);
        return child;
    };
    try { await fn(); } finally { T.spawnTool = realSpawn; T.state.ffmpeg = realFf; }
}
test("Só vídeo: o arquivo que já existia nunca perde o áudio", () => withFakeFfmpeg(async () => {
    const dir = path.join(TMP, "strip");
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "v [1] [video].mp4"), copy = path.join(dir, "v [1] [video] (2).mp4");
    fs.writeFileSync(file, "com audio");
    eq(await D.stripAudio(file, () => {}, true).promise, copy);
    eq([fs.readFileSync(file, "utf8"), fs.readFileSync(copy, "utf8")], ["com audio", "sem audio"]);
    // recém-baixado: troca no lugar, como antes
    eq(await D.stripAudio(file, () => {}, false).promise, file);
    eq(fs.readFileSync(file, "utf8"), "sem audio");
    eq(fs.readdirSync(dir).length, 2, "sem sobras");
}));
// Fila com tudo em volta de mentira. over: { opts, files, existing, essential, dl (HDLDownloader) }
function fakeQueue(over) {
    const el = () => ({ dataset: {}, style: {}, q: {}, appendChild() {}, insertBefore() {}, setAttribute() {},
        querySelector(s) { return (this.q[s] = this.q[s] || el()); } });
    const out = { imported: null, items: [], downloads: 0 };
    const queueEl = el();
    queueEl.insertBefore = (li) => { out.items.push(li); };
    const q = {
        require, Promise, Date, setTimeout, HDL_CONFIG: ctx.HDL_CONFIG, HDLI18n: I, HDLLog: ctx.HDLLog, localStorage: fakeStorage,
        document: { createElement: el, createElementNS: el },
        HDLTools: { ensureDir() {} }, HDLToolsUI: { ensureEssential: over.essential || (() => Promise.resolve()) },
        HDLProject: { info: { path: "x" }, refresh: () => Promise.resolve(), helmetDir: () => over.dir },
        HDLPreview: { parseUrls: () => ({ valid: ["https://x/y"], invalid: [] }), cachedInfo: () => null, reset() {} },
        HDLBridge: { available: true, call: (n, a) => { out.imported = a[0].split(",").map(decodeURIComponent); return Promise.resolve({ imported: 2, result: true }); } },
        HDLUi: { els: { queue: queueEl, urlInput: { value: "" } }, hasNode: true, setStatus() {}, appendLog() {}, fmtBytes: () => "", readOptions: () => over.opts },
        HDLDownloader: Object.assign({
            CODECS: D.CODECS, isInside: D.isInside, canceledError: D.canceledError, reencodeOutput: D.reencodeOutput, compatWarning: () => null,
            download: () => { out.downloads++; return { created: [], finished: [], existing: over.existing || [], printFile: "", readFinished: () => [], cancel() {},
                promise: Promise.resolve({ files: over.files, partialError: null }) }; },
            probe: () => Promise.resolve({ width: 1280, height: 720, vcodec: "h264", acodec: "aac" })
        }, over.dl)
    };
    vm.createContext(q);
    vm.runInContext(fs.readFileSync(path.join(JS, "queue.js"), "utf8"), q, { filename: "queue.js" });
    out.Q = q.HDLQueue;
    out.text = (i) => out.items[i].q[".q-state"].textContent;
    out.cancel = (i) => out.Q.onListClick({ target: { closest: () => ({ dataset: { action: "cancel" }, closest: () => out.items[i] }) } });
    out.idle = async () => { for (let i = 0; i < 100 && out.Q.isRunning(); i++) await new Promise((r) => setTimeout(r, 5)); ok(!out.Q.isRunning(), "a fila não terminou"); };
    return out;
}

test("fila: avisa o que já existia, arquivo por arquivo, e importa o resultado", async () => {
    const dir = path.join(TMP, "fila"), old = path.join(dir, "Antigo.mp4"), fresh = path.join(dir, "Novo.mp4");
    const kept = {};
    const f = fakeQueue({ dir, opts: { content: "video", mode: "original", compat: true }, files: [old, fresh], existing: [old.toUpperCase()], dl: {
        stripAudio: (x, log, keep) => { kept[path.basename(x)] = keep; return { cancel() {}, promise: Promise.resolve(keep ? x + "#2" : x) }; }
    } });
    f.Q.enqueue();
    await f.idle();
    eq(kept, { "Antigo.mp4": true, "Novo.mp4": false });
    eq(f.imported, [old + "#2", fresh]);
});
test("fila: playlist em Reencode apaga o intermediário novo e deixa o que já existia", async () => {
    const dir = path.join(TMP, "fila reencode");
    fs.mkdirSync(dir, { recursive: true });
    const files = ["Antigo.mkv", "Novo.mkv", "Convertido.mkv"].map((n) => path.join(dir, n));
    files.forEach((x) => fs.writeFileSync(x, "x"));
    const f = fakeQueue({ dir, opts: { content: "both", mode: "reencode", codec: "h264", encoder: "cpu" }, files,
        existing: [files[0], path.join(dir, "Convertido.webm"), path.join(dir, "Novo.f137.mp4")],
        dl: { reencode: (x, out) => { fs.writeFileSync(out, "y"); return { cancel() {}, promise: Promise.resolve() }; } } });
    f.Q.enqueue();
    await f.idle();
    eq(files.map((x) => fs.existsSync(x)), [true, false, true]);
    ok(f.imported.length === 3 && f.imported.every((x) => fs.existsSync(x) && files.indexOf(x) < 0), "importa os reencodados");
});
test("fila: cancelar durante a instalação das ferramentas para na hora", async () => {
    let say = null, calls = 0;
    const f = fakeQueue({ dir: path.join(TMP, "fila c1"), opts: { content: "audio" }, files: [path.join(TMP, "a.mp3")],
        essential: (onText) => { say = say || onText; return ++calls === 1 ? new Promise(() => {}) : Promise.resolve(); } });
    f.Q.enqueue();
    await new Promise((r) => setTimeout(r, 5));
    say("Instalando FFmpeg");
    eq(f.text(0), "Instalando FFmpeg");
    f.cancel(0);
    await f.idle();
    say("Instalando FFmpeg 90%"); // a instalação continua, mas não mexe mais neste item
    eq([f.text(0), f.downloads], ["Cancelado", 0]);
    f.Q.enqueue(); // a fila continua funcionando
    await f.idle();
    eq(f.downloads, 1);
});
test("fila: cancelar logo antes do reencode não começa o encode", async () => {
    for (const step of ["probe", "detectGpu"]) {
        let encodes = 0;
        const dir = path.join(TMP, "fila c2 " + step), dl = {
            detectGpu: () => Promise.resolve({}), gpuVideoArgs: () => [],
            reencode: () => { encodes++; return { cancel() {}, promise: Promise.resolve() }; }
        };
        const g = fakeQueue({ dir, opts: { content: "both", mode: "both", codec: "h264", encoder: "gpu" }, files: [path.join(dir, "a.mkv")],
            dl: Object.assign({}, dl, { [step]: () => { g.cancel(0); return Promise.resolve({ width: 1, height: 1 }); } }) });
        g.Q.enqueue();
        await g.idle();
        eq([g.text(0), encodes], ["Cancelado", 0], step);
    }
});
test("parseTime: segundos e 00:01:30", () => {
    eq(D.parseTime("90"), 90);
    eq(D.parseTime("1:30"), 90);
    eq(D.parseTime("00:01:30"), 90);
    eq(D.parseTime(""), null);
    ok(isNaN(D.parseTime("abc")), "texto inválido");
});

// ---------------------------------------------------------------------------------
// Mensagens de erro

test("friendlyError: sem internet, site não suportado, login", () => {
    const net = T.NETWORK_MESSAGE;
    eq(D.friendlyError("Unable to download webpage: <urlopen error [Errno 11001] getaddrinfo failed>"), net);
    eq(D.friendlyError("Unable to download webpage: HTTPSConnection(host='x', port=443): Failed to resolve 'x'"), net);
    eq(D.friendlyError("Failed to establish a new connection: [WinError 10061] Nenhuma conexão pôde ser feita"), net);
    eq(D.friendlyError("getaddrinfo ENOTFOUND github.com"), net);
    eq(D.friendlyError("Unable to download webpage: <urlopen error [Errno -2] Name or service not known>"), net);
    // arquivo ou pasta que não existe não é falta de internet
    ["[Errno 2] No such file or directory: 'x'", "[Errno 3] No such process"].forEach((m) => eq(D.friendlyError(m), m));
    ok(/não é suportado/.test(D.friendlyError("Unsupported URL: https://example.com/")), "não suportado");
    ok(/Cookies do navegador/.test(D.friendlyError("Sign in to confirm you're not a bot")), "login");
    eq(D.friendlyError("Unable to download webpage: HTTP Error 404: Not Found"),
        "Unable to download webpage: HTTP Error 404: Not Found", "404 não vira dica de cookies");
});

test("Ferramentas: atualizar sem internet mostra o aviso na linha do yt-dlp", async () => {
    const node = () => ({ textContent: "", style: {}, disabled: false, className: "", closest: () => ({ className: "" }) });
    const els = { ytdlpInfo: node(), ffmpegInfo: node(), denoInfo: node(), btnYtdlp: node(), btnFfmpeg: node(),
        btnDeno: node(), toolsSummary: node(), logDetails: { open: false } };
    let status = null;
    const fakeTools = {
        whenDetected: () => Promise.resolve(), isWin: true, isNetworkError: T.isNetworkError, NETWORK_MESSAGE: T.NETWORK_MESSAGE,
        state: { ytdlp: { version: "2025.10.22", source: "managed" }, ffmpeg: { version: "7.1", source: "managed" }, deno: null },
        updateYtdlp: () => Promise.reject(new Error("getaddrinfo ENOTFOUND github.com / Não foi possível baixar (O nome remoto n�o p�de ser resolvido)"))
    };
    const tctx = { HDL_CONFIG: ctx.HDL_CONFIG, HDLI18n: I, HDLLog: ctx.HDLLog, HDLTools: fakeTools, HDLQueue: { isRunning: () => false },
        HDLUi: { els, hasNode: true, appendLog() {}, updateEncoderHint() {}, fmtBytes: () => "", setStatus: (m, k) => { status = [m, k]; } },
        Promise, setTimeout, localStorage: fakeStorage };
    vm.createContext(tctx);
    vm.runInContext(fs.readFileSync(path.join(JS, "tools-ui.js"), "utf8"), tctx, { filename: "tools-ui.js" });
    tctx.HDLToolsUI.onButton("ytdlp");
    await new Promise((r) => setTimeout(r, 50));
    eq(els.ytdlpInfo.textContent, "Sem conexão com a internet — a versão 2025.10.22 continua");
    ok(/Sem conexão/.test(status[0]) && status[1] === "error", JSON.stringify(status));
    ok(!els.btnYtdlp.disabled, "botão liberado de novo");
});

// Card Ferramentas com ferramentas de mentira. over: o que muda no HDLTools.
function toolsPanel(over) {
    const node = () => ({ textContent: "", style: {}, closest: () => ({}) });
    const els = { autoUpdateCheckbox: { checked: true } };
    ["ytdlpInfo", "ffmpegInfo", "denoInfo", "btnYtdlp", "btnFfmpeg", "btnDeno", "toolsSummary"].forEach((k) => { els[k] = node(); });
    const installed = [];
    const tools = { isWin: true, isNetworkError: () => false, state: { ytdlp: null, ffmpeg: null, deno: null }, whenDetected: () => Promise.resolve() };
    [["installYtdlp", "ytdlp"], ["updateYtdlp", "ytdlp"], ["installFfmpeg", "ffmpeg"], ["installDeno", "deno"]].forEach(([fn, k]) => {
        tools[fn] = async () => { installed.push(fn); return (tools.state[k] = { version: "1", source: "managed" }); };
    });
    Object.assign(tools, over);
    const c = { HDL_CONFIG: ctx.HDL_CONFIG, HDLI18n: I, HDLLog: ctx.HDLLog, HDLTools: tools, HDLQueue: { isRunning: () => false }, HDLDownloader: D,
        HDLUi: { els, hasNode: true, appendLog() {}, updateEncoderHint() {}, fmtBytes: () => "", setStatus() {} }, Promise, Date, localStorage: fakeStorage };
    vm.createContext(c);
    vm.runInContext(fs.readFileSync(path.join(JS, "tools-ui.js"), "utf8"), c, { filename: "tools-ui.js" });
    return { ui: c.HDLToolsUI, tools, installed };
}
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

test("Ferramentas: Download logo ao abrir espera a detecção em vez de reinstalar", async () => {
    const p = toolsPanel();
    const found = { version: "2026.01.01", source: "managed" };
    p.tools.whenDetected = () => pause(20).then(() => { Object.assign(p.tools.state, { ytdlp: found, ffmpeg: found, deno: found }); });
    await p.ui.ensureEssential();
    eq(p.installed, []);
    const none = toolsPanel(); // na primeira vez, instala tudo
    await none.ui.ensureEssential();
    eq(none.installed, ["installYtdlp", "installFfmpeg", "installDeno"]);
});
test("Ferramentas: cancelar durante a instalação não começa a próxima", async () => {
    const p = toolsPanel();
    let canceled = false;
    const real = p.tools.installYtdlp;
    p.tools.installYtdlp = () => { canceled = true; return real(); };
    let err = null;
    await p.ui.ensureEssential(null, () => canceled).catch((e) => { err = e; });
    ok(err && err.canceled, "deveria terminar como cancelado");
    eq(p.installed, ["installYtdlp"]);
});
test("Ferramentas: sem internet, a checagem diária não conta como feita", async () => {
    const key = ctx.HDL_CONFIG.UPDATE_KEY;
    delete store[key];
    const p = toolsPanel({ latestYtdlpVersion: () => Promise.resolve(null) });
    p.tools.state.ytdlp = { version: "2026.01.01", source: "managed" };
    p.ui.maybeAutoUpdate();
    await pause(10);
    ok(!store[key], "gravou a data sem ter conseguido checar");
    p.tools.latestYtdlpVersion = () => Promise.resolve("2026.01.01");
    p.ui.maybeAutoUpdate();
    await pause(10);
    ok(store[key], "deveria gravar a data");
    delete store[key];
});

// ---------------------------------------------------------------------------------
// Ponte painel -> Premiere (host/index.jsx rodando sobre a imitação da API)

function loadBridge(host, extensionPath) {
    const logs = [];
    const bctx = {
        window: { __adobe_cep__: {} }, SystemPath: { EXTENSION: "x" }, Promise, setTimeout, JSON, HDLI18n: I,
        CSInterface: function () {
            this.evalScript = (s, cb) => {
                let o;
                try { o = String(vm.runInContext(s, host)); } catch (e) { o = "EvalScript error."; }
                setTimeout(() => cb(o), 0);
            };
            this.getSystemPath = () => extensionPath;
        }
    };
    vm.createContext(bctx);
    vm.runInContext(fs.readFileSync(path.join(JS, "bridge.js"), "utf8"), bctx, { filename: "bridge.js" });
    bctx.HDLBridge.setLogger((l) => logs.push(l));
    return { B: bctx.HDLBridge, logs };
}

test("ponte: importa arquivos com nomes difíceis, sem duplicar", async () => {
    const proj = path.join(TMP, "Projeto D’Ávila 'x' 100% & ; 🎬");
    const dir = path.join(proj, "Helmet DL");
    fs.mkdirSync(dir, { recursive: true });
    const names = ["vídeo 剪辑 🎬.mp4", "a,b;c'd e.mp4", "linha\u2028sep.mp4", "${x}`); alert(1); x.mp4"];
    const files = names.map((n) => { const p = path.join(dir, n); fs.writeFileSync(p, "x"); return p; });
    const host = mock.makeContext(path.join(proj, "proj.prproj"));
    vm.createContext(host);
    vm.runInContext(fs.readFileSync(path.join(EXT, "host", "index.jsx"), "utf8").replace(/^\uFEFF/, ""), host);
    const { B } = loadBridge(host, EXT);

    const info = await B.call("hdl_getProjectInfo");
    eq(info.path, path.join(proj, "proj.prproj"));
    const list = files.map(encodeURIComponent).join(",");
    const r1 = await B.call("hdl_importFiles", [list, "Helmet DL"]);
    eq([r1.imported, r1.skipped, r1.bin], [4, 0, "Helmet DL"]);
    eq(host._imported.map((i) => i.path), files, "caminhos chegaram intactos");
    const r2 = await B.call("hdl_importFiles", [list, "Helmet DL"]);
    eq([r2.imported, r2.skipped], [0, 4], "segunda vez");
    eq(await B.hostVersion(), ctx.HDL_CONFIG.CLIENT_VERSION, "versão do host = versão do painel");
});
test("ponte: recusa função fora da lista e escapa U+2028", async () => {
    const host = mock.makeContext("");
    vm.createContext(host);
    const { B } = loadBridge(host, EXT);
    let msg = "";
    await B.call("app.quit", []).catch((e) => { msg = e.message; });
    ok(/não permitida/.test(msg), msg);
    eq(B._toScriptString("a\u2028b\u2029c\"d"), "\"a\\u2028b\\u2029c\\\"d\"");
});
test("ponte: host não carregado vira mensagem clara", async () => {
    const host = {};
    vm.createContext(host);
    const { B, logs } = loadBridge(host, path.join(TMP, "nao-existe"));
    let msg = "";
    await B.call("hdl_getProjectInfo").catch((e) => { msg = e.message; });
    ok(/reinstale a extensão/.test(msg), msg);
    ok(logs.some((l) => /EvalScript error/.test(l)), "detalhe técnico no log");
});

// ---------------------------------------------------------------------------------
// Idioma (inglês padrão, português opcional)

// Frases do código: tr("…") e N("…") nos arquivos do painel.
function codeKeys() {
    const keys = new Set();
    fs.readdirSync(JS).filter((f) => f.endsWith(".js") && f !== "CSInterface.js" && f !== "i18n.js").forEach((f) => {
        const src = fs.readFileSync(path.join(JS, f), "utf8");
        const re = /\b(?:tr|N)\(\s*"((?:[^"\\]|\\.)*)"/g;
        let m;
        while ((m = re.exec(src))) keys.add(JSON.parse('"' + m[1] + '"'));
    });
    return keys;
}

// Textos fixos do index.html (conteúdo das tags e title/placeholder/aria-label).
function htmlTexts() {
    const html = fs.readFileSync(path.join(EXT, "client", "index.html"), "utf8")
        .replace(/<script[\s\S]*?<\/script>/g, "").replace(/<!--[\s\S]*?-->/g, "");
    const body = html.slice(html.indexOf("<body"));
    const out = new Set();
    let m;
    const tre = />([^<>]+)</g;
    while ((m = tre.exec(body))) { const s = m[1].trim(); if (s) out.add(s.replace(/&quot;/g, '"').replace(/&amp;/g, "&")); }
    const are = /\b(?:title|placeholder|aria-label)="([^"]*)"/g;
    while ((m = are.exec(body))) if (m[1].trim()) out.add(m[1]);
    return out;
}

// Iguais nos dois idiomas (nomes, formatos, números).
const SAME_IN_BOTH = /^(Helmet DL|Download|Downloads|Log|yt-dlp|FFmpeg|Deno|Original|Remux|CPU|GPU|MP4|MOV|MKV|WAV|English|Português \(Brasil\)|Language \/ Idioma|Firefox|Chrome|Edge|Brave|Opera|Vivaldi|[\w.\/ ()+-]*\d[\w.\/ ()+-]*|[\d:]+|—)$/;

test("idioma: toda frase do código tem tradução em inglês", () => {
    const missing = [...codeKeys()].filter((k) => !Object.prototype.hasOwnProperty.call(I.EN, k));
    eq(missing, [], "sem tradução");
});
test("idioma: todo texto do index.html tem tradução (ou é igual nos dois)", () => {
    const missing = [...htmlTexts()].filter((k) => !Object.prototype.hasOwnProperty.call(I.EN, k) && !SAME_IN_BOTH.test(k));
    eq(missing, [], "sem tradução");
});
test("idioma: mensagens do host/index.jsx têm tradução", () => {
    const host = fs.readFileSync(path.join(EXT, "host", "index.jsx"), "utf8");
    const re = /hdl_fail\("([^"]+)"/g;
    let m, n = 0;
    while ((m = re.exec(host))) {
        n++;
        const msg = m[1] + (/: $/.test(m[1]) ? "x" : "");
        ok(Object.prototype.hasOwnProperty.call(I.EN, msg) || Object.prototype.hasOwnProperty.call(I.EN, m[1] + "{0}"), m[1]);
    }
    ok(n >= 4, "achou as mensagens do host");
});
test("idioma: tradução usa os mesmos {0} {1} da frase original", () => {
    const marks = (s) => (s.match(/\{\d\}/g) || []).sort().join();
    const bad = Object.keys(I.EN).filter((k) => marks(k) !== marks(I.EN[k]));
    eq(bad, [], "marcadores diferentes");
    const unused = Object.keys(I.EN).filter((k) => !codeKeys().has(k) && !htmlTexts().has(k) &&
        !/^(Nenhum projeto aberto\.|Erro ao ler o projeto: \{0\}|Nenhum arquivo encontrado para importar\.|Erro ao importar no Premiere: \{0\})$/.test(k));
    eq(unused, [], "tradução que ninguém usa");
});
test("idioma: inglês é o padrão, português traduz de volta, host traduzido", () => {
    const c = { HDL_CONFIG: ctx.HDL_CONFIG };
    vm.createContext(c);
    vm.runInContext(fs.readFileSync(path.join(JS, "i18n.js"), "utf8"), c, { filename: "i18n.js" });
    const L = c.HDLI18n;
    eq(L.lang(), "en", "padrão sem nada salvo");
    eq(L.t("Baixando {0}", "50%"), "Downloading 50%");
    eq(L.t("frase que não está no dicionário {0}", 1), "frase que não está no dicionário 1");
    eq(L.tMessage("Erro ao importar no Premiere: Error: x"), "Error importing into Premiere: Error: x");
    eq(L.tMessage("Nenhum projeto aberto."), "No project open.");
    eq(L.tMessage("outra coisa"), "outra coisa");
    L.setLang("pt");
    eq(L.t("Baixando {0}", "50%"), "Baixando 50%");
    eq(L.tMessage("Nenhum projeto aberto."), "Nenhum projeto aberto.");
    L.setLang("xx");
    eq(L.lang(), "pt", "idioma desconhecido é ignorado");
});
test("idioma: mensagem de rede em inglês ainda é reconhecida como erro de rede", () => {
    I.setLang("en");
    try {
        ["No connection to github.com", "The download stopped responding.", "The connection dropped during the download.",
            "Timed out connecting to 1.2.3.4"].forEach((m) => ok(T.isNetworkError(m), m));
        eq(D.friendlyError("getaddrinfo ENOTFOUND github.com"), I.EN[T.NETWORK_MESSAGE]);
    } finally { I.setLang("pt"); }
});

// ---------------------------------------------------------------------------------
// Versões e pacote

test("versão igual no manifest, no painel e no host", () => {
    const manifest = fs.readFileSync(path.join(EXT, "CSXS", "manifest.xml"), "utf8");
    const host = fs.readFileSync(path.join(EXT, "host", "index.jsx"), "utf8");
    const v = ctx.HDL_CONFIG.CLIENT_VERSION;
    eq(manifest.match(/ExtensionBundleVersion="([^"]+)"/)[1], v, "ExtensionBundleVersion");
    eq(manifest.match(/<Extension Id="[^"]+" Version="([^"]+)"/)[1], v, "Extension Version");
    eq(host.match(/HDL_HOST_VERSION = "([^"]+)"/)[1], v, "HDL_HOST_VERSION");
});
test("host/index.jsx salvo com BOM (acentos no ExtendScript)", () => {
    const b = fs.readFileSync(path.join(EXT, "host", "index.jsx"));
    eq([b[0], b[1], b[2]], [0xEF, 0xBB, 0xBF]);
});
test("nenhum innerHTML, eval ou new Function no painel", () => {
    fs.readdirSync(JS).filter((f) => f.endsWith(".js") && f !== "CSInterface.js").forEach((f) => {
        const src = fs.readFileSync(path.join(JS, f), "utf8").replace(/\/\/.*$/gm, "");
        ok(!/\.innerHTML\s*=|\.outerHTML\s*=|insertAdjacentHTML|\beval\s*\(|new Function\s*\(/.test(src), f);
    });
    const html = fs.readFileSync(path.join(EXT, "client", "index.html"), "utf8");
    ok(!/<script[^>]+src="https?:/i.test(html), "script de CDN no index.html");
});

// ---------------------------------------------------------------------------------

(async () => {
    for (const [name, fn] of queue) {
        try {
            await fn();
            passed++;
            console.log("  ok   " + name);
        } catch (e) {
            failed++;
            console.log("  FALHOU " + name + "\n         " + e.message);
        }
    }
    fs.rmSync(TMP, { recursive: true, force: true });
    console.log("\n" + passed + " passaram, " + failed + " falharam");
    process.exit(failed ? 1 : 0);
})();
