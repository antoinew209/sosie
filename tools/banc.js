// Banc de test du backend : execute apps-script/Code.gs dans node avec des stubs Apps Script et des
// reponses Gemini / SerpApi / pages produit simulees. Aucune cle, aucun appel reseau.
// usage : node tools/banc.js
const fs = require("fs"), path = require("path"), vm = require("vm"), assert = require("assert");
const code = fs.readFileSync(path.join(__dirname, "..", "apps-script", "Code.gs"), "utf8");

function monde(routeur) {
  const props = {API_KEY: "k", GEMINI_API_KEY: "g", SERPAPI_KEY: "s"};
  const fichiers = {};
  let nId = 0;
  const appels = [], lots = [], drive = {lectures: 0, ecritures: 0};
  const fichier = (nom, contenu) => {
    const id = "f" + (++nId);
    const f = {id, nom, contenu, corbeille: false, partage: null,
      getId: () => id, isTrashed: () => f.corbeille, setTrashed: v => { f.corbeille = v; },
      getBlob: () => ({getDataAsString: () => { drive.lectures++; return f.contenu; }}), setContent: c => { drive.ecritures++; f.contenu = c; },
      setSharing: (a, p) => { f.partage = a + "/" + p; }};
    fichiers[id] = f;
    return f;
  };
  const dossier = {createFile: (a, b) => typeof a === "string" ? fichier(a, b) : fichier("blob", "(image)"),
    getFilesByName: nom => { const l = Object.values(fichiers).filter(f => f.nom === nom); return {hasNext: () => l.length > 0, next: () => l.shift()}; }};
  const rep = (code, corps) => ({getResponseCode: () => code, getContentText: () => typeof corps === "string" ? corps : JSON.stringify(corps),
    getBlob: () => ({getContentType: () => corps && corps.image ? corps.image : "text/html", getBytes: () => [1, 2, 3]})});
  const fetch = (url, opt) => {
    opt = opt || {};
    const payload = opt.payload ? JSON.parse(opt.payload) : null;
    appels.push({url, payload});
    const r = routeur(url, payload, opt);
    if (r === "DNS") throw new Error("Address unavailable: " + url);
    return rep(r[0], r[1]);
  };
  const cache = {};
  const ctx = {
    console: {log: () => {}}, JSON, Math, Date, String, Number, Array, Object, RegExp, Error, isNaN, encodeURIComponent, parseInt,
    PropertiesService: {getScriptProperties: () => ({
      getProperty: k => props[k] == null ? null : props[k], setProperty: (k, v) => { props[k] = String(v); },
      deleteProperty: k => { delete props[k]; }})},
    UrlFetchApp: {fetch, fetchAll: reqs => { lots.push(reqs.map(q => q.url)); return reqs.map(q => fetch(q.url, q)); }},
    Utilities: {formatDate: (d, tz, f) => f === "yyyy-MM-dd" ? "2026-12-01" : "2026-12-01T21:00", getUuid: () => "id" + String(++nId).padStart(6, "0") + "-0000",
      sleep: () => {}, base64Decode: s => s, base64Encode: () => "b64", newBlob: () => ({})},
    DriveApp: {getFoldersByName: () => ({hasNext: () => true, next: () => dossier}), createFolder: () => dossier,
      getFileById: id => { if (!fichiers[id]) throw new Error("absent"); return fichiers[id]; }, getRootFolder: () => dossier,
      Access: {ANYONE_WITH_LINK: "ANYONE_WITH_LINK"}, Permission: {VIEW: "VIEW"}},
    MimeType: {PLAIN_TEXT: "text/plain"},
    LockService: {getScriptLock: () => ({waitLock: () => {}, releaseLock: () => {}})},
    ContentService: {createTextOutput: t => ({setMimeType: () => t}), MimeType: {JSON: "json"}},
    ScriptApp: {getProjectTriggers: () => [], deleteTrigger: () => {},
      newTrigger: () => { const b = {timeBased: () => b, after: () => b, onMonthDay: () => b, atHour: () => b, inTimezone: () => b, create: () => b}; return b; }},
    Logger: {log: () => {}},
    CacheService: {getScriptCache: () => ({get: k => cache[k] == null ? null : cache[k], put: (k, v) => { cache[k] = v; }, remove: k => { delete cache[k]; }, getAll: ks => { const o = {}; ks.forEach(k => { if (cache[k] != null) o[k] = cache[k]; }); return o; }})}
  };
  vm.createContext(ctx);
  vm.runInContext(code, ctx);
  ctx.SEUIL_CANDIDATS = 0; // par defaut pas d assouplissement ; les tests d assouplissement le remettent a 20
  return {ctx, props, appels, fichiers, lots, drive, cache};
}

// --- reponses simulees -------------------------------------------------------
const gem = (texte) => [200, {status: "completed", steps: [{type: "model_output", content: [{type: "text", text: texte,
  annotations: [{type: "url_citation", url: "https://exemple.lu", title: "exemple.lu"}]}]}]}];
const PAGE_SUBDUED = `<html><head><meta property="og:image" content="//cdn.subdued.com/jean.jpg">
<script type="application/ld+json">{"@context":"https://schema.org","@graph":[{"@type":"BreadcrumbList"},
{"@type":"Product","name":"Jean droit Lexi","brand":{"@type":"Brand","name":"Subdued"},"material":"100% cotone",
"offers":[{"@type":"Offer","price":"89.90","priceCurrency":"EUR","availability":"InStock"}]}]}</script></head>
<body><p>Composition : 100% coton. Fabrique en Italie.</p></body></html>`;
const PAGE_ZARA = `<html><head><meta property="product:price:amount" content="35,95"><meta property="product:price:currency" content="EUR">
<meta property="og:title" content="Jean straight ZW"><meta property="og:image" content="https://static.zara.net/j.jpg"></head>
<body>Composition 98% coton 2% elasthanne</body></html>`;
const PRODUIT_IA = {nom: "Jean droit Lexi", marque: "Subdued", categorie: "jean", genre: "femme", couleur: "bleu brut",
  coupe: "droite taille haute", composition: "", prix: 0, devise: "EUR", details: ["toile rigide", "5 poches"],
  qualite: "Coton 100 % rigide.", requete: "jean droit brut taille haute Subdued"};

function routeurBase(sur) {
  sur = sur || {};
  return (url, p) => {
    if (url.indexOf("generativelanguage") >= 0) {
      const outils = (p.tools || []).map(t => t.type).join(",");
      const t = p.input[p.input.length - 1].text || p.input;
      if (sur.gemini) { const r = sur.gemini(p, outils, t); if (r) return r; }
      if (outils === "url_context") return gem("Voici :\n```json\n" + JSON.stringify(PRODUIT_IA) + "\n```");
      if (outils === "google_search" && /^gemini-2/.test(p.model)) return [404, {error: {message: "no longer available to new users"}}];
      if (outils === "google_search" && p.model !== sur.g3) return [429, {error: {message: "quota 0"}}];
      if (!outils && /Voici des resultats Google/.test(t)) return gem('{"nouveautes":[{"titre":"Gemini 3.9 Flash","resume":"Nouveau modele.","lien":"https://ai.google.dev/x","date":"2026-11-20","interet":"moyen"}]}');
      if (outils === "google_search" && /magasin physique/.test(t)) return gem(JSON.stringify({enseignes: [
        {nom: "Zara", magasin_lu: "oui", lieux: "Grand-Rue, Cloche d'Or"}, {nom: "Asos", magasin_lu: "non", lieux: ""}]}));
      if (outils === "google_search" && /nouveautes/.test(t)) return gem('{"nouveautes":[{"titre":"Gemini 3.9 Flash","resume":"Nouveau modele.","lien":"https://ai.google.dev/x","date":"2026-11-20","interet":"moyen"}]}');
      if (outils === "google_search") return gem("Resultats :\n```json\n" + JSON.stringify({articles: [
        {marque: "Zara", nom: "Jean straight", prix: 39.95, devise: "EUR", url: "https://www.zara.com/lu/jean-straight.html", composition: "", pourquoi: "meme coupe"},
        {marque: "Fantome", nom: "Jean invente", prix: 20, devise: "EUR", url: "https://www.fantome.example/jean", composition: "", pourquoi: "?"}]}) + "\n```");
      if (p.response_format && /livre-t-elle au Grand-Duche/.test(t)) {
        const lignes = t.split("\n").filter(l => /^\d+\. /.test(l));
        return gem(JSON.stringify({marchands: lignes.map(l => ({n: Number(l.split(".")[0]), livre: /mango/i.test(l) ? "oui" : /asos/i.test(l) ? "inconnu" : "non"}))}));
      }
      if (p.response_format && /Candidats/.test(t)) {
        const n = (t.match(/^\d+\. /gm) || []).length;
        const res = [];
        const lignes = t.split("\n").filter(l => /^\d+\. /.test(l));
        for (let i = 0; i < n; i++) res.push({i, marque: i === 0 ? "Zara" : "Asos", garder: i !== 2, similarite: 8 - i, qualite: 6, qualiteConnue: i === 0, raison: "proche",
          livreLu: /site: mango/i.test(lignes[i]) ? "oui" : /asos/i.test(lignes[i]) ? "inconnu" : "non"});
        return gem(JSON.stringify({resultats: res, conseil: "Regarder le grammage."}));
      }
      if (p.response_format) return gem(JSON.stringify(PRODUIT_IA));
      return gem("ok");
    }
    if (url.indexOf("serpapi.com/account") >= 0) return [200, {plan_searches_left: 200, total_searches_left: 200, searches_per_month: 250}];
    if (url.indexOf("engine=google_maps") >= 0) {
      const q = decodeURIComponent(url.match(/[?&]q=([^&]*)/)[1]);
      if (/^Zara /.test(q)) return [200, {local_results: [
        {title: "ZARA", address: "1 Rue Henri Schnadt, 2530 Gasperich Luxembourg", gps_coordinates: {latitude: 49.578, longitude: 6.118}},
        {title: "Zara", address: "Route d'Arlon, 8050 Bertrange", gps_coordinates: {latitude: 49.611, longitude: 6.054}},
        {title: "Zara", address: "Centre commercial, 57100 Thionville", gps_coordinates: {latitude: 49.357, longitude: 6.168}},
        {title: "Zara Kids", address: "Rue de la Gare, 8011 Strassen, Luxembourg"},
        {title: "Zara Ancien", address: "Grand-Rue, 1660 Luxembourg", hours: "Permanently closed"}]}];
      return [200, {local_results: [{title: "Bershka", address: "2530 Gasperich Luxembourg"}]}];
    }
    if (url.indexOf("engine=google&") >= 0) return [200, {organic_results: [
      {title: "Gemini API pricing update", link: "https://ai.google.dev/x", snippet: "Free tier...", date: "Nov 20, 2026"}]}];
    if (url.indexOf("engine=google_lens") >= 0) return [200, {visual_matches: [
      {title: "Asos Design jean droit", link: "https://www.asos.com/fr/jean/123", source: "ASOS", thumbnail: "https://img/a.jpg"}]}];
    if (url.indexOf("engine=google_shopping") >= 0) return [200, {shopping_results: [
      {title: "Jean droit brut femme", product_link: "https://www.google.com/shopping/product/1", source: "Mango", extracted_price: 49.99, thumbnail: "https://img/m.jpg", rating: 4.5, reviews: 12},
      {title: "Jean droit brut femme", product_link: "https://www.google.com/shopping/product/1b", source: "Mango", extracted_price: 49.99}]}];
    if (url.indexOf("subdued") >= 0) return sur.subdued || [200, PAGE_SUBDUED];
    if (url.indexOf("zara.com") >= 0) return [200, PAGE_ZARA];
    if (url.indexOf("fantome") >= 0) return [404, "not found"];
    if (url.indexOf("asos.com") >= 0) return [403, "bot"];
    return [404, ""];
  };
}

let ok = 0;
function test(nom, f) { try { f(); ok++; console.log("ok   " + nom); } catch (e) { console.log("ECHEC " + nom + "\n     " + (e.stack || e).toString().split("\n").slice(0, 3).join("\n     ")); process.exitCode = 1; } }

test("cle invalide refusee", () => {
  const {ctx} = monde(routeurBase());
  assert.strictEqual(ctx.handle({key: "x", fn: "data"}).error, "cle invalide");
});

test("analyser : page lisible -> donnees structurees prioritaires sur l'IA", () => {
  const {ctx, appels} = monde(routeurBase());
  const p = ctx.handle({key: "k", fn: "analyser", args: [{url: "https://www.subdued.com/fr/jean-lexi?c=1"}]}).result;
  assert.strictEqual(p.prix, 89.9);
  assert.strictEqual(p.prixVerifie, true);
  assert.strictEqual(p.marque, "Subdued");
  assert.strictEqual(p.composition, "100% cotone");
  assert.strictEqual(p.image, "https://cdn.subdued.com/jean.jpg");
  assert.ok(!/subdued/i.test(p.requete), "la marque est retiree de la requete : " + p.requete);
  const g = appels.filter(a => a.payload && a.payload.model);
  assert.strictEqual(g.length, 1);
  assert.ok(!g[0].payload.tools, "pas d'outil quand la page se lit");
  assert.ok(/Composition : 100% coton/.test(g[0].payload.input[0].text));
});

test("analyser : page fermee (403) -> lecture d'URL par Gemini, JSON libre", () => {
  const {ctx, appels} = monde(routeurBase({subdued: [403, "no"]}));
  const p = ctx.handle({key: "k", fn: "analyser", args: [{texte: "regarde https://www.subdued.com/fr/jean-lexi stp"}]}).result;
  assert.strictEqual(p.nom, "Jean droit Lexi");
  assert.strictEqual(p.prix, 0);
  assert.strictEqual(p.url, "https://www.subdued.com/fr/jean-lexi");
  const g = appels.filter(a => a.payload && a.payload.model);
  assert.strictEqual(g[0].payload.tools[0].type, "url_context");
});

test("analyser : modele sature -> modele suivant", () => {
  let n = 0;
  const {ctx} = monde(routeurBase({gemini: (p) => (n++ === 0 ? [503, {error: {message: "high demand"}}] : null)}));
  const p = ctx.handle({key: "k", fn: "analyser", args: [{texte: "jean droit brut"}]}).result;
  assert.strictEqual(p.categorie, "jean");
});

test("modele sature : passe en dernier 5 min (plus re-essaye a chaque appel), echecs repartis ensemble", () => {
  const vus = [];
  const w = monde(routeurBase({gemini: (p) => { vus.push(p.model); return p.model === "gemini-3.5-flash-lite" ? [503, {error: {message: "high demand"}}] : null; }}));
  w.ctx.handle({key: "k", fn: "analyser", args: [{texte: "jean droit brut"}]});
  assert.strictEqual(vus[0], "gemini-3.5-flash-lite");
  assert.ok(w.cache["sature_gemini-3.5-flash-lite"], "sature note");
  vus.length = 0;
  const p = w.ctx.handle({key: "k", fn: "analyser", args: [{texte: "jean droit brut"}]}).result;
  assert.strictEqual(p.categorie, "jean");
  assert.strictEqual(vus[0], "gemini-3.6-flash", vus.join(","));
  assert.ok(vus.indexOf("gemini-3.5-flash-lite") < 0, vus.join(","));
  // en parallele : 1re vague sur 3.5-lite (si non sature) -> 503 -> 2e vague ensemble sur 3.6
  delete w.cache["sature_gemini-3.5-flash-lite"];
  vus.length = 0;
  const r = w.ctx.appelsIA_([1, 2, 3].map(i => ({modeles: w.ctx.GEMINI_MODELES, texte: "Dis " + i})));
  assert.ok(r.every(x => x && !x.erreur), JSON.stringify(r).slice(0, 200));
  assert.strictEqual(vus.join(","), "gemini-3.5-flash-lite,gemini-3.5-flash-lite,gemini-3.5-flash-lite,gemini-3.6-flash,gemini-3.6-flash,gemini-3.6-flash");
});

test("analyser : rien a analyser -> erreur claire", () => {
  const {ctx} = monde(routeurBase());
  assert.ok(/colle un lien/.test(ctx.handle({key: "k", fn: "analyser", args: [{}]}).error));
});

let PRODUIT, RECOLTE;
const G3 = "gemini-3.8-flash";
function mondeG3(routeur) { const w = monde(routeur || routeurBase({g3: G3})); w.props.RECHERCHE_G3 = G3; return w; }

test("chercher : sans recherche Gemini -> Lens + Shopping seulement, aucun appel Gemini", () => {
  const {ctx, appels} = monde(routeurBase());
  PRODUIT = ctx.handle({key: "k", fn: "analyser", args: [{url: "https://www.subdued.com/fr/jean-lexi"}]}).result;
  const avant = appels.length;
  const r = ctx.handle({key: "k", fn: "chercher", args: [PRODUIT, null]});
  assert.ok(!r.error, r.error);
  assert.strictEqual(r.result.candidats.map(x => x.origine).join(), "lens,shopping");
  assert.ok(!appels.slice(avant).some(a => a.payload && a.payload.model), "aucun appel Gemini");
  assert.strictEqual(r.result.notes.length, 0, JSON.stringify(r.result.notes));
  const shop = appels.find(a => /google_shopping/.test(a.url)).url;
  assert.ok(/max_price=95/.test(shop) && /gl=fr/.test(shop), shop);
  const lens = appels.find(a => /google_lens/.test(a.url)).url;
  assert.ok(/url=https%3A%2F%2Fcdn.subdued.com/.test(lens));
});

test("chercher : avec recherche Gemini (veille) -> + articles web, liens morts ecartes, prix verifies", () => {
  const {ctx} = mondeG3();
  const r = ctx.handle({key: "k", fn: "chercher", args: [PRODUIT, null]});
  assert.ok(!r.error, r.error);
  RECOLTE = r.result;
  const c = RECOLTE.candidats;
  assert.strictEqual(c.map(x => x.origine).join(), "lens,shopping,ia");
  const zara = c.find(x => /zara/.test(x.url));
  assert.strictEqual(zara.prix, 35.95, "prix lu sur la page");
  assert.strictEqual(zara.prixVerifie, true);
  assert.ok(/98% coton/.test(zara.composition), zara.composition);
  assert.ok(!c.find(x => /fantome/.test(x.url)), "lien 404 de l'IA ecarte");
  assert.ok(RECOLTE.notes.some(n => /1 article/.test(n)));
  assert.strictEqual(c.find(x => /asos/.test(x.url)).lienVerifie, undefined, "page Lens pas ouverte pendant la recherche");
});

test("chercher : photo sans image de page -> fichier Drive public puis corbeille", () => {
  const {ctx, fichiers, appels} = monde(routeurBase());
  const p = Object.assign({}, PRODUIT, {image: "", url: ""});
  const r = ctx.handle({key: "k", fn: "chercher", args: [p, {data: "xxx", type: "image/jpeg"}]});
  assert.ok(!r.error, r.error);
  const f = Object.values(fichiers).find(x => x.nom === "blob");
  assert.ok(f && f.corbeille && f.partage === "ANYONE_WITH_LINK/VIEW");
  assert.ok(appels.some(a => /google_lens/.test(a.url) && /drive.google.com/.test(decodeURIComponent(a.url))));
});

test("trouver : ni SerpApi ni recherche Gemini -> resultat vide explique, pas d'erreur", () => {
  const w = monde(routeurBase());
  delete w.props.SERPAPI_KEY;
  const r = w.ctx.handle({key: "k", fn: "trouver", args: [PRODUIT, null]});
  assert.ok(!r.error, r.error);
  assert.strictEqual(r.result.vide, true);
  assert.ok(r.result.notes.some(n => /SerpApi/.test(n)), JSON.stringify(r.result.notes));
});

test("chercher : quota SerpApi epuise -> aucune requete Lens/Shopping", () => {
  const base = routeurBase({g3: G3});
  const w = mondeG3((url, p) => url.indexOf("serpapi.com/account") >= 0 ? [200, {total_searches_left: 1}] : base(url, p));
  const r = w.ctx.handle({key: "k", fn: "chercher", args: [PRODUIT, null]}).result;
  assert.ok(!w.appels.some(a => /engine=/.test(a.url)));
  assert.ok(r.notes.some(n => /[eé]puis[eé]/.test(n)));
});

test("chercher : adresse introuvable dans le lot -> verification une par une", () => {
  const base = routeurBase({g3: G3});
  const w = mondeG3((url, p) => url.indexOf("fantome") >= 0 ? "DNS" : base(url, p));
  const r = w.ctx.handle({key: "k", fn: "chercher", args: [PRODUIT, null]});
  assert.ok(!r.error, r.error);
  assert.ok(!r.result.candidats.find(x => /fantome/.test(x.url)));
});

test("classer : notes, economies, magasins LU par Google Maps, enregistrement, cache", () => {
  const w = monde(routeurBase());
  const rec = w.ctx.handle({key: "k", fn: "classer", args: [PRODUIT, RECOLTE]}).result;
  assert.strictEqual(rec.resultats.length, RECOLTE.candidats.length);
  const zara = rec.resultats.find(x => /zara/.test(x.url));
  assert.strictEqual(zara.economiePct, Math.round(100 * (89.9 - 35.95) / 89.9));
  const z = rec.resultats[0];
  assert.strictEqual(z.lu.statut, "oui", "Zara (marque du 1er) au Luxembourg");
  assert.strictEqual(z.lu.lieux, "Gasperich, Bertrange, Strassen", "Thionville (GPS hors LU) et magasin ferme exclus : " + z.lu.lieux);
  assert.strictEqual(rec.resultats[1].lu.statut, "non", "Asos : aucun lieu a son nom");
  assert.strictEqual(rec.resultats[2].garder, false);
  assert.strictEqual(rec.conseil, "Regarder le grammage.");
  const maps = () => w.appels.filter(a => /google_maps/.test(a.url)).length;
  assert.strictEqual(maps(), 2);
  assert.ok(w.appels.some(a => /google_maps/.test(a.url) && /ll=%4049.6116/.test(a.url)));
  const etat = w.ctx.handle({key: "k", fn: "data"}).result;
  assert.strictEqual(etat.historique.length, 1);
  assert.strictEqual(etat.historique[0].nom, "Jean droit Lexi");
  w.ctx.handle({key: "k", fn: "classer", args: [PRODUIT, RECOLTE]});
  assert.strictEqual(maps(), 2, "enseignes deja connues : pas de nouvelle requete Maps");
  const r = w.ctx.handle({key: "k", fn: "recherche", args: [rec.id]}).result;
  assert.strictEqual(r.id, rec.id);
  const e2 = w.ctx.handle({key: "k", fn: "supprimer", args: [rec.id]}).result;
  assert.strictEqual(e2.historique.length, 1);
});

test("classer : livraison au Luxembourg (URL sure, sinon avis Gemini en cache)", () => {
  const w = monde(routeurBase());
  const rec = w.ctx.handle({key: "k", fn: "classer", args: [PRODUIT, RECOLTE]}).result;
  const par = f => rec.resultats.find(f).livraison.statut;
  assert.strictEqual(par(x => /zara\.com\/lu\//.test(x.url)), "oui", "site /lu/");
  assert.strictEqual(par(x => x.marchand === "Mango"), "probable", "avis Gemini");
  assert.strictEqual(par(x => /asos/.test(x.url)), "inconnu");
  const gem = () => w.appels.filter(a => a.payload && a.payload.model).length;
  assert.strictEqual(gem(), 1, "livraison demandee dans le meme appel que le classement");
  assert.ok(w.appels.some(a => a.payload && /livre au Luxembourg/.test(JSON.stringify(a.payload))));
});

test("classer : enseigne connue et ses variantes -> aucune requete Maps", () => {
  const w = monde(routeurBase({gemini: (p, outils, t) => p.response_format && /Candidats/.test(t) && /Zara Woman/.test(t)
    ? gem(JSON.stringify({resultats: [{i: 0, marque: "Zara Woman", garder: true, similarite: 8, qualite: 5, qualiteConnue: false, raison: ""}], conseil: ""}))
    : null}));
  w.ctx.handle({key: "k", fn: "classer", args: [PRODUIT, RECOLTE]});
  const n0 = w.appels.filter(a => /google_maps/.test(a.url)).length;
  assert.ok(n0 > 0);
  const variante = {titre: "Jean Zara Woman", marque: "Zara Woman", url: "https://www.zara.com/fr/p2.html", prix: 30, devise: "EUR", origine: "lens"};
  const rec = w.ctx.handle({key: "k", fn: "classer", args: [PRODUIT, {candidats: [variante]}]}).result;
  assert.strictEqual(w.appels.filter(a => /google_maps/.test(a.url)).length, n0, "pas de nouvelle requete");
  assert.strictEqual(rec.resultats[0].lu.statut, "oui");
});

test("trouver : Lens + Shopping en parallele, Maps en parallele, 1 seul appel Gemini, 1 lecture + 1 ecriture Drive", () => {
  const w = monde(routeurBase());
  const avant = {l: w.drive.lectures, e: w.drive.ecritures};
  const r = w.ctx.handle({key: "k", fn: "trouver", args: [PRODUIT, null]});
  assert.ok(!r.error, r.error);
  const rec = r.result;
  assert.ok(rec.resultats.length >= 2 && rec.id);
  const lotSerp = w.lots.find(l => l.some(u => /google_lens/.test(u)));
  assert.ok(lotSerp && lotSerp.some(u => /google_shopping/.test(u)), "Lens et Shopping dans le meme lot");
  const lotMaps = w.lots.filter(l => l.some(u => /google_maps/.test(u)));
  assert.strictEqual(lotMaps.length, 1, "Maps en un seul lot");
  assert.strictEqual(w.appels.filter(a => a.payload && a.payload.model).length, 1, "un seul appel Gemini");
  assert.strictEqual(w.drive.ecritures - avant.e, 1, "une seule ecriture Drive");
  assert.ok(w.drive.lectures - avant.l <= 2, "lectures Drive : " + (w.drive.lectures - avant.l));
  const e = w.ctx.handle({key: "k", fn: "data"}).result;
  assert.strictEqual(e.historique[0].url, "https://www.subdued.com/fr/jean-lexi", "url gardee pour rouvrir sans relancer");
  assert.strictEqual(Number(w.props.SERP_RESTE), 200 - 2 - lotMaps[0].length, "quota decompte sans rappeler SerpApi");
  assert.strictEqual(w.appels.filter(a => /account\.json/.test(a.url)).length, 1, "Account API lue une seule fois");
});

test("ordre du classement : photo exacte d'abord, puis Lens et Shopping alternes", () => {
  const w = monde(routeurBase());
  const o = w.ctx.ordonne_([{origine: "lens", titre: "l1"}, {origine: "lens", titre: "l2"}, {origine: "shopping", titre: "s1"},
    {origine: "shopping", titre: "s2", assoupli: 1}, {origine: "lens", titre: "e1", exact: true}]).map(c => c.titre);
  assert.strictEqual(o.join(","), "e1,l1,s1,l2,s2");
});

test("verifier : prix des pages lus APRES l'affichage, enregistres, chronometre", () => {
  const base = routeurBase();
  const w = monde((url, p) => {
    if (url.indexOf("engine=google_lens") >= 0) return [200, {visual_matches: [
      {title: "Asos Design jean droit", link: "https://www.asos.com/fr/jean/123", source: "ASOS"},
      // 3e place du classement = ecartee par le faux Gemini (Lens et Shopping alternent depuis le 03/12)
      {title: "Mango jean droit", link: "https://shop.mango.com/fr/jean/9", source: "Mango"},
      {title: "Arket jean droit", link: "https://www.arket.com/fr/p1", source: "Arket"}]}];
    if (url.indexOf("arket.com") >= 0) return [200, '<script type="application/ld+json">{"@type":"Product","name":"Jean","offers":{"price":"59","priceCurrency":"EUR"}}</script>'];
    return base(url, p);
  });
  const rec = w.ctx.handle({key: "k", fn: "trouver", args: [PRODUIT, null]}).result;
  assert.ok(!w.appels.some(a => /arket\.com\/fr/.test(a.url)), "aucune page marchande ouverte pendant la recherche");
  const arket0 = rec.resultats.find(x => /arket/.test(x.url));
  assert.strictEqual(arket0.prix, 0);
  assert.ok(rec.aVerifier >= 2, "a verifier : " + rec.aVerifier);
  ["lensShopping", "classement", "magasins", "drive"].forEach(k => assert.ok(rec.chrono[k] >= 0, "chrono " + k));
  const v = w.ctx.handle({key: "k", fn: "verifier", args: [rec.id]}).result;
  const arket = v.resultats.find(x => /arket/.test(x.url));
  assert.strictEqual(arket.prix, 59);
  assert.strictEqual(arket.prixVerifie, true);
  assert.strictEqual(arket.economiePct, Math.round(100 * (89.9 - 59) / 89.9));
  assert.strictEqual(v.resultats.find(x => /asos/.test(x.url)).lienVerifie, false, "403 : garde, non verifie");
  assert.strictEqual(v.verifie, true);
  assert.ok(v.chrono.prix >= 0);
  const relu = w.ctx.handle({key: "k", fn: "recherche", args: [rec.id]}).result;
  assert.strictEqual(relu.resultats.find(x => /arket/.test(x.url)).prix, 59, "enregistre dans l'historique");
  // 03/12 : par lots (temps d'Apps Script) : l'app rappelle tant qu'il en reste
  w.ctx.VERIF_LOT = 1;
  const rec2 = w.ctx.handle({key: "k", fn: "trouver", args: [PRODUIT, null]}).result;
  let v2 = w.ctx.handle({key: "k", fn: "verifier", args: [rec2.id]}).result, n = 1;
  assert.strictEqual(v2.verifie, undefined, "1er lot : pas fini");
  assert.ok(v2.aVerifier >= 1);
  while (!v2.verifie && n < 10) { v2 = w.ctx.handle({key: "k", fn: "verifier", args: [rec2.id]}).result; n++; }
  assert.strictEqual(v2.verifie, true);
  assert.strictEqual(v2.resultats.find(x => /arket/.test(x.url)).prix, 59);
});

test("verifier par morceaux (app en parallele) : chaque morceau ecrit ses cartes, puis verifierFin ; site muet ecarte", () => {
  const base = routeurBase();
  const w = monde((url, p) => {
    if (url.indexOf("engine=google_lens") >= 0) return [200, {visual_matches: [
      {title: "Asos Design jean droit", link: "https://www.asos.com/fr/jean/123", source: "ASOS"},
      {title: "Mango jean droit", link: "https://shop.mango.com/fr/jean/9", source: "Mango"},
      {title: "Arket jean droit", link: "https://www.arket.com/fr/p1", source: "Arket"}]}];
    if (url.indexOf("arket.com") >= 0) return [200, '<script type="application/ld+json">{"@type":"Product","name":"Jean","offers":{"price":"59","priceCurrency":"EUR"}}</script>'];
    return base(url, p);
  });
  const rec = w.ctx.handle({key: "k", fn: "trouver", args: [PRODUIT, null]}).result;
  const urls = rec.resultats.filter(c => (c.garder || c.presse) && !c.prixVerifie && c.origine !== "shopping" && c.lienVerifie === undefined).map(c => c.url);
  assert.ok(urls.some(u => /arket/.test(u)));
  // un site reste « en cours d'ouverture » depuis 2 min (execution coupee) : il n'est plus ouvert
  w.cache["vp_asos.com"] = String(Date.now() - 120000);
  const nAvant = w.appels.length;
  const r = w.ctx.handle({key: "k", fn: "verifier", args: [rec.id, urls]}).result;
  assert.ok(!w.appels.slice(nAvant).some(a => /asos\.com/.test(a.url)), "asos muet pas rouvert");
  assert.strictEqual(r.maj.find(x => /arket/.test(x.url)).prix, 59);
  let relu = w.ctx.handle({key: "k", fn: "recherche", args: [rec.id]}).result;
  assert.strictEqual(relu.resultats.find(x => /arket/.test(x.url)).prix, 59, "ecrit par le morceau");
  assert.ok(!relu.verifie);
  const fin = w.ctx.handle({key: "k", fn: "verifierFin", args: [rec.id]}).result;
  assert.strictEqual(fin.verifie, true);
  assert.strictEqual(fin.resultats.find(x => /arket/.test(x.url)).prix, 59);
});

test("analyser : chronometre page + IA renvoye", () => {
  const {ctx} = monde(routeurBase());
  const p = ctx.handle({key: "k", fn: "analyser", args: [{url: "https://www.subdued.com/fr/jean-lexi"}]}).result;
  assert.ok(p.chrono.page >= 0 && p.chrono.ia >= 0);
  const w = monde(routeurBase());
  const rec = w.ctx.handle({key: "k", fn: "trouver", args: [p, null]}).result;
  assert.strictEqual(rec.produit.chrono, undefined, "chrono de lecture pas stocke dans le produit");
});

test("site bloque (Sezane) : image donnee par Gemini -> Google Lens lance quand meme", () => {
  const base = routeurBase({subdued: [403, "cloudflare"], gemini: (p, outils) => outils === "url_context"
    ? gem(JSON.stringify(Object.assign({}, PRODUIT_IA, {image: "https://media.sezane.com/pull-joseph.jpg"}))) : null});
  const w = monde(base);
  const p = w.ctx.handle({key: "k", fn: "analyser", args: [{url: "https://www.subdued.com/fr/pull"}]}).result;
  assert.strictEqual(p.image, "https://media.sezane.com/pull-joseph.jpg");
  w.ctx.handle({key: "k", fn: "trouver", args: [p, null]});
  assert.ok(w.appels.some(a => /google_lens/.test(a.url) && /media.sezane.com/.test(decodeURIComponent(a.url))));
});

test("page bloquee et Gemini sans requete -> requete de secours, jamais « undefined »", () => {
  const w = monde(routeurBase({subdued: [403, "cloudflare"], gemini: (p, outils) => outils === "url_context"
    ? gem(JSON.stringify({nom: "Pull Joseph", marque: "Sezane", categorie: "pull", couleur: "marron glace"})) : null}));
  const p = w.ctx.handle({key: "k", fn: "analyser", args: [{url: "https://www.subdued.com/fr/pull"}]}).result;
  assert.strictEqual(p.requete, "pull marron glace");
  const w2 = monde(routeurBase({subdued: [403, "x"], gemini: (q, outils) => outils === "url_context" ? gem('{"nom":"Pull Joseph"}') : null}));
  const p2 = w2.ctx.handle({key: "k", fn: "analyser", args: [{url: "https://www.subdued.com/fr/pull"}]}).result;
  assert.strictEqual(p2.requete, "Pull Joseph");
});

const shopListe = (n, pre) => ({shopping_results: Array.from({length: n}, (_, i) =>
  ({title: pre + " " + i, product_link: "https://www.google.com/shopping/product/" + pre + i, source: "Boutique" + i, extracted_price: 40 + i}))});

test("assouplissement : strict trop maigre -> paliers jusqu'a 20 articles, plus proches classes d'abord", () => {
  const base = routeurBase();
  const w = monde((url, p) => {
    const u = decodeURIComponent(url);
    if (!/engine=google_shopping/.test(u)) return base(url, p);
    if (/max_price/.test(u)) return [200, {search_information: {}}];                   // strict : rien
    if (/q=pull marron femme/.test(u)) return [200, {categorized_shopping_results: [shopListe(25, "large")]}]; // palier 2
    return [200, shopListe(3, "sansplafond")];                                          // palier 1
  });
  w.ctx.SEUIL_CANDIDATS = 20;
  assert.strictEqual(w.ctx.ASSOUPLIR_MAX, 1, "1 palier en production (quota, 02/12)");
  w.ctx.ASSOUPLIR_MAX = 3; // le test verifie l'enchainement des paliers
  assert.strictEqual(w.ctx.SERP_PAR_RECHERCHE, 2, "2 credits par recherche en production (03/12)");
  w.ctx.SERP_PAR_RECHERCHE = 5;
  const p = Object.assign({}, PRODUIT, {image: "", categorie: "pull", couleur: "marron", genre: "femme"});
  const r = w.ctx.handle({key: "k", fn: "trouver", args: [p, null]});
  assert.ok(!r.error, r.error);
  const shop = w.appels.filter(a => /google_shopping/.test(a.url)).map(a => decodeURIComponent(a.url));
  assert.strictEqual(shop.length, 3, "strict + 2 paliers, le 3e inutile : " + shop.join("\n"));
  assert.ok(!/max_price/.test(shop[1]) && /q=jean droit brut taille haute femme/.test(shop[1]), shop[1]);
  assert.ok(/q=pull marron femme/.test(shop[2]), shop[2]);
  assert.ok(r.result.sources.some(x => /assoupli 2 « pull marron femme » sans plafond de prix \(25\)/.test(x)), JSON.stringify(r.result.sources));
  assert.ok(r.result.notes.some(n => /assouplie en 2 palier/.test(n)));
  const ordre = r.result.resultats.map(x => x.assoupli || 0);
  assert.strictEqual(ordre.join(), ordre.slice().sort((a, b) => a - b).join(), "paliers stricts classes avant les larges");
  assert.strictEqual(Number(w.props.SERP_RESTE), 200 - 3 - w.appels.filter(a => /google_maps/.test(a.url)).length, "1 credit par palier");
});

test("assouplissement : strict deja riche (>= 20) -> aucun palier, aucun credit de plus", () => {
  const base = routeurBase();
  const w = monde((url, p) => /engine=google_shopping/.test(url) ? [200, shopListe(24, "strict")] : base(url, p));
  w.ctx.SEUIL_CANDIDATS = 20;
  const r = w.ctx.handle({key: "k", fn: "trouver", args: [PRODUIT, null]});
  assert.strictEqual(w.appels.filter(a => /google_shopping/.test(a.url)).length, 1);
  assert.ok(!r.result.notes.some(n => /assouplie/.test(n)));
});

test("assouplissement : tout est vide -> 1 palier au plus (02/12) puis resultat vide explique", () => {
  const base = routeurBase();
  const w = monde((url, p) => /engine=google_shopping/.test(url) ? [200, {}] : base(url, p));
  w.ctx.SEUIL_CANDIDATS = 20;
  const p = Object.assign({}, PRODUIT, {image: "", categorie: "pull", couleur: "marron", genre: "femme"});
  const r = w.ctx.handle({key: "k", fn: "trouver", args: [p, null]});
  assert.strictEqual(w.appels.filter(a => /google_shopping/.test(a.url)).length, 2, "strict + 1 palier");
  assert.strictEqual(r.result.vide, true);
  assert.ok(r.result.notes.some(n => /Google Lens non lanc[eé]/.test(n)));
});

test("rien trouve : resultat vide (pas d'interruption), chaque source expliquee, rien dans l'historique", () => {
  const base = routeurBase();
  const w = monde((url, p) => /engine=google_shopping/.test(url) ? [200, {}] : base(url, p));
  const p = Object.assign({}, PRODUIT, {image: ""});
  const r = w.ctx.handle({key: "k", fn: "trouver", args: [p, null]});
  assert.ok(!r.error, r.error);
  const t = r.result.sources.concat(r.result.notes).join(" | ");
  assert.strictEqual(r.result.vide, true);
  assert.ok(/Google Shopping « [^»]+ » \(0\)/.test(t) &&/Google Lens non lanc[eé]/.test(t) && /Requ[eê]te Shopping/.test(t), t);
  assert.strictEqual(w.ctx.handle({key: "k", fn: "data"}).result.historique.length, 0);
  assert.ok(!/google_domain/.test(w.appels.find(a => /google_shopping/.test(a.url)).url), "google_domain retire (regression du 02/12)");
});

test("2e requete Shopping : lancee en parallele, sans la marque, ignoree si identique", () => {
  const w = monde(routeurBase());
  const p = Object.assign({}, PRODUIT, {image: "", requete2: "jean brut coupe droite"});
  w.ctx.handle({key: "k", fn: "trouver", args: [p, null]});
  const qs = w.appels.filter(a => /google_shopping/.test(a.url)).map(a => decodeURIComponent(a.url.match(/[?&]q=([^&]*)/)[1]).replace(/\+/g, " "));
  assert.ok(qs.some(q => /jean brut coupe droite/.test(q)) && qs.length >= 2, qs.join(" / "));
  const o = w.ctx.produitPropre_({requete: "sac bowling cuir", requete2: "Prada sac bowling cuir", marque: "Prada"}, {}, "");
  assert.strictEqual(o.requete2, "", "identique a la 1re une fois la marque retiree");
});

test("classement IA incomplet -> articles non notes gardes (5/10), note explicative", () => {
  const w = monde(routeurBase({gemini: (p, outils, t) => p.response_format && /Candidats/.test(t)
    ? gem(JSON.stringify({resultats: [{i: 0, marque: "Zara", garder: true, similarite: 8, qualite: 6, qualiteConnue: true, raison: "", livreLu: "oui"}], conseil: ""}))
    : null}));
  const rec = w.ctx.handle({key: "k", fn: "trouver", args: [PRODUIT, null]}).result;
  assert.ok(rec.resultats.length >= 2);
  assert.ok(rec.resultats.every(x => x.garder), "aucun ecarte faute de note");
  assert.strictEqual(rec.resultats[1].similarite, 5);
  assert.strictEqual(rec.resultats[1].nonNote, true);
  assert.ok(rec.notes.some(n => /pas not[eé] 1 article/.test(n)), JSON.stringify(rec.notes));
  assert.ok(rec.version && rec.diag.some(d => d.moteur === "google_shopping" && d.http === 200 && /shopping_results/.test(d.cles)), JSON.stringify(rec.diag));
});

test("testerSources : version, quota, Shopping reel, Gemini", () => {
  const w = monde(routeurBase());
  const l = w.ctx.handle({key: "k", fn: "testerSources"}).result;
  const t = l.join("\n");
  assert.ok(/Version du serveur/.test(t) && /requetes restantes ce mois : 200/.test(t) && /« pull femme » : 2 article/.test(t) && /HTTP 200/.test(t), t);
});

test("Shopping nouvelle mise en page : articles sans lien ni prix numerique quand meme lus", () => {
  const {ctx} = monde(routeurBase());
  const l = ctx.lireShopping_({shopping_results: [
    {position: 1, title: "Pull col rond alpaga", source: "Mango", price: "59,99 €", thumbnail: "https://img/1.jpg", product_id: "123"},
    {position: 2, title: "Pull maille marron", source: "Zara", extracted_price: 35.95},
    {position: 3, source: "Sans titre"}]});
  assert.strictEqual(l.length, 2);
  assert.strictEqual(l[0].prix, 59.99);
  assert.strictEqual(l[0].prixVerifie, true);
  assert.strictEqual(l[0].url, "https://www.google.com/search?tbm=shop&q=" + encodeURIComponent("Pull col rond alpaga Mango"));
  assert.strictEqual(l[1].prix, 35.95);
});

test("Shopping : lien avec espaces non encodes (cas reel du 02/12) -> lu quand meme", () => {
  const {ctx} = monde(routeurBase());
  const l = ctx.lireShopping_({shopping_results: [{position: 1, title: "Pull femme", product_id: "1", source: "Mango", extracted_price: 29.99,
    product_link: "https://www.google.com/search?ibp=oshop&q=pull femme&prds=catalogid:1,pvo:3&gl=fr"}]});
  assert.strictEqual(l.length, 1);
  assert.strictEqual(l[0].url, "https://www.google.com/search?ibp=oshop&q=pull%20femme&prds=catalogid:1,pvo:3&gl=fr");
  assert.strictEqual(ctx.urlPropre_("pas une url"), "");
  assert.strictEqual(ctx.urlPropre_("javascript:alert(1)"), "");
});

test("dedoublonnage : liens google.com/search?... distincts gardes (bug reel : 90 -> 1)", () => {
  const base = routeurBase();
  const lien = (q, id) => "https://www.google.com/search?ibp=oshop&q=" + q + "&prds=catalogid:" + id + ",productid:" + id + "&gl=fr";
  const w = monde((url, p) => /engine=google_shopping/.test(url)
    ? [200, {shopping_results: Array.from({length: 25}, (_, i) => ({title: "Pull " + i, source: "Boutique " + i, extracted_price: 30 + i, product_link: lien("pull femme", 1000 + i)}))}]
    : base(url, p));
  w.ctx.SEUIL_CANDIDATS = 20;
  const rec = w.ctx.handle({key: "k", fn: "trouver", args: [Object.assign({}, PRODUIT, {image: ""}), null]}).result;
  assert.ok(rec.resultats.length >= 20, "candidats : " + rec.resultats.length);
  assert.strictEqual(w.appels.filter(a => /google_shopping/.test(a.url)).length, 1, "assez d'articles : aucun palier, aucun credit gaspille");
  const {ctx} = w;
  assert.strictEqual(ctx.cleUrl_("https://shop.com/p?utm_source=x&srsltid=y"), ctx.cleUrl_("https://shop.com/p"));
  assert.notStrictEqual(ctx.cleUrl_("https://shop.com/p?id=1"), ctx.cleUrl_("https://shop.com/p?id=2"));
});

test("indices de l'adresse : modele et couleur (Sezane), references ignorees", () => {
  const {ctx} = monde(routeurBase());
  assert.strictEqual(ctx.indicesUrl_("https://www.sezane.com/fr-fr/product/pull-joseph/marron-glace#size-XXS").join("|"), "pull joseph|marron glace");
  assert.strictEqual(ctx.indicesUrl_("https://www.zara.com/lu/fr/jean-straight-zw-p04365242.html?v1=1").join("|"), "jean straight zw");
  assert.strictEqual(ctx.indicesUrl_("").length, 0);
});

test("analyser : site bloque, Gemini url_context en echec -> indices de l'adresse, pas d'interruption", () => {
  const w = monde(routeurBase({subdued: [403, "x"], gemini: (p, outils) => outils === "url_context" ? [500, {}] : null}));
  const r = w.ctx.handle({key: "k", fn: "analyser", args: [{url: "https://www.subdued.com/fr-fr/product/pull-joseph/marron-glace"}]});
  assert.ok(!r.error, r.error);
  const prompts = w.appels.filter(a => a.payload && a.payload.model).map(a => JSON.stringify(a.payload.input));
  assert.ok(prompts.some(t => /Mots de l'adresse/.test(t) && /pull joseph/.test(t) && /marron glace/.test(t)), prompts.join("\n"));
  assert.strictEqual(r.result.lecture.methode, "gemini");
  assert.strictEqual(r.result.lecture.essais, 2);
});

test("lecture de page : refus en mobile -> 2e essai en navigateur de bureau", () => {
  const base = routeurBase();
  const w = monde((url, p, opt) => /subdued/.test(url)
    ? (/iPhone/.test((opt.headers || {})["User-Agent"]) ? [403, "bot"] : [200, PAGE_SUBDUED]) : base(url, p, opt));
  const p = w.ctx.handle({key: "k", fn: "analyser", args: [{url: "https://www.subdued.com/fr/jean-lexi"}]}).result;
  assert.strictEqual(p.prix, 89.9);
  assert.strictEqual(p.prixVerifie, true);
  assert.strictEqual(p.lecture.methode, "page");
});

test("tenue : pieces reperees (vetements + sac), cadres remis dans l'ordre, minuscules ecartees", () => {
  const w = monde(routeurBase({gemini: (p, outils, t) => /piece de mode/.test(t) ? gem(JSON.stringify({pieces: [
    {nom: "veste en jean bleu", categorie: "veste", box_2d: [120, 200, 480, 800]},
    {nom: "jean droit brut", categorie: "jean", box_2d: [900, 300, 450, 700]},
    {nom: "sac cabas camel", categorie: "sac", box_2d: [400, 650, 620, 900]},
    {nom: "bague", categorie: "bijou", box_2d: [500, 500, 510, 510]},
    {nom: "sans cadre", categorie: "x", box_2d: [1, 2]}]})) : null}));
  const r = w.ctx.handle({key: "k", fn: "detecter", args: [{data: "xxx", type: "image/jpeg"}]});
  assert.ok(!r.error, r.error);
  const p = r.result.pieces;
  assert.strictEqual(p.map(x => x.categorie).join(), "veste,jean,sac");
  assert.strictEqual(p[1].box.join(), "450,300,900,700", "ymin/ymax remis dans l'ordre");
  assert.strictEqual(w.props.RECHERCHES_JOUR, undefined, "la detection ne compte pas dans les recherches du jour");
  const sch = JSON.stringify(w.appels.find(a => a.payload && /Candidats/.test(JSON.stringify(a.payload)) ) || {});
  assert.ok(!/accessoire, lot/.test(sch));
  assert.ok(/error/.test(JSON.stringify(w.ctx.handle({key: "k", fn: "detecter", args: [null]}))));
});

test("budget : plafond Shopping = budget, garde a tous les paliers ; SafeSearch partout", () => {
  const base = routeurBase();
  const w = monde((url, p) => /engine=google_shopping/.test(url) ? [200, {}] : base(url, p));
  w.ctx.SEUIL_CANDIDATS = 20;
  const p = Object.assign({}, PRODUIT, {budget: 30, categorie: "pull", couleur: "marron", genre: "femme"});
  w.ctx.handle({key: "k", fn: "trouver", args: [p, null]});
  const shop = w.appels.filter(a => /google_shopping/.test(a.url)).map(a => a.url);
  assert.ok(shop.length >= 1);
  assert.ok(shop.every(u => /max_price=30(&|$)/.test(u)), shop.join("\n"));
  assert.ok(w.appels.filter(a => /engine=google_(lens|shopping)/.test(a.url)).every(a => /safe=active/.test(a.url)));
  const sans = Object.assign({}, PRODUIT, {budget: 0});
  assert.strictEqual(w.ctx.plafondPrix_(sans), 95, "sans budget : prix + 5 %");
  assert.strictEqual(w.ctx.plafondPrix_(Object.assign({}, sans, {budget: 200})), 95, "budget plus large que le prix : prix + 5 %");
});

test("detecter : cadres des visages renvoyes pour le floutage", () => {
  const w = monde(routeurBase({gemini: (p, outils, t) => /piece de mode/.test(t) ? gem(JSON.stringify({
    pieces: [{nom: "veste", categorie: "veste", box_2d: [100, 100, 500, 500]}], visages: [{box_2d: [20, 400, 140, 300]}, {box_2d: [1]}]})) : null}));
  const r = w.ctx.handle({key: "k", fn: "detecter", args: [{data: "x", type: "image/jpeg"}]}).result;
  assert.strictEqual(r.visages.length, 1);
  assert.strictEqual(r.visages[0].join(), "20,300,140,400");
});

test("analyser : photo + nom de piece -> consigne prioritaire sur cet article", () => {
  const w = monde(routeurBase());
  w.ctx.handle({key: "k", fn: "analyser", args: [{texte: "chemise rose a motifs", photo: {data: "x", type: "image/jpeg"}}]});
  const t = JSON.stringify(w.appels.find(a => a.payload && a.payload.model).payload.input);
  assert.ok(/ARTICLE A DECRIRE/.test(t) && /chemise rose a motifs/.test(t) && !/Precisions de l'utilisateur/.test(t), t);
});

test("combine : Vision trouve la photo exacte, Gemini la marque, Brave cherche chez la marque (SerpApi vide) -> original", () => {
  const base = routeurBase({gemini: (p, outils, t) => {
    if (p.response_format && /meme photo :/.test(t)) {
      assert.ok(/IZAC/.test(t), "indices Vision transmis a Gemini");
      return gem(JSON.stringify({marque: "Izac", modele: "polo manches longues", confiance: "haute", requete: "polo homme manches longues maille bleu marine"}));
    }
    if (p.response_format && /Candidats/.test(t)) {
      const lignes = t.split("\n").filter(l => /^\d+\. /.test(l));
      return gem(JSON.stringify({resultats: lignes.map((l, i) => /izac/i.test(l)
        ? {i, marque: "Izac", garder: true, memeArticle: true, similarite: 10, qualite: 7, qualiteConnue: false, raison: "meme polo", livreLu: "oui"}
        : {i, marque: "Autre", garder: true, memeArticle: false, similarite: 6, qualite: 5, qualiteConnue: false, raison: "proche", livreLu: "oui"}), conseil: ""}));
    }
    return null;
  }});
  const visionRep = {responses: [{webDetection: {
    webEntities: [{description: "IZAC", score: 0.8}, {description: "Polo shirt", score: 0.6}],
    bestGuessLabels: [{label: "polo izac bleu marine"}],
    pagesWithMatchingImages: [
      {url: "https://www.izac.fr/polo-marine-123.html", pageTitle: "Polo <b>manches longues</b> marine - IZAC", fullMatchingImages: [{url: "https://img/izac.jpg"}]},
      {url: "https://www.blogmode.fr/look", pageTitle: "Le look du jour", partialMatchingImages: [{url: "https://img/blog.jpg"}]},
      {url: "https://www.pinterest.fr/pin/9", pageTitle: "Pin"}]}}]};
  const w = monde((url, p, o) => /vision\.googleapis/.test(url) ? [200, visionRep]
    : /api\.search\.brave\.com/.test(url) ? [200, {web: {results: [{title: "Polo maille bleu marine", url: "https://www.celio.com/polo", profile: {name: "celio"}}]}}]
    : /serpapi\.com\/account/.test(url) ? [200, {total_searches_left: 0}] : base(url, p, o));
  w.props.VISION_API_KEY = "v"; w.props.BRAVE_API_KEY = "b";
  const prod = Object.assign({}, PRODUIT, {marque: "", url: "", image: "", nom: "polo bleu marine", categorie: "polo", genre: "homme",
    requete: "polo homme manches longues bleu marine", requete2: "polo maille col boutonne marine"});
  const photo = {data: "eA==", type: "image/jpeg"};
  const rec = w.ctx.handle({key: "k", fn: "trouver", args: [prod, photo, photo]}).result;
  const v = w.appels.filter(a => /vision\.googleapis/.test(a.url));
  assert.strictEqual(v.length, 1);
  const pl = typeof v[0].payload === "string" ? JSON.parse(v[0].payload) : v[0].payload;
  assert.strictEqual(pl.requests[0].image.content, "eA==");
  assert.ok(!w.appels.some(a => /serpapi\.com\/search/.test(a.url)), "aucun credit SerpApi");
  const qb = w.appels.filter(a => /api\.search\.brave\.com/.test(a.url)).map(a => decodeURIComponent(a.url.match(/[?&]q=([^&]*)/)[1]));
  assert.ok(qb.some(q => /^"Izac" /.test(q)), "recherche de la marque via Brave : " + qb.join(" / "));
  assert.ok(qb.some(q => /maille bleu marine/.test(q)), "2e requete tiree des titres : " + qb.join(" / "));
  const orig = rec.resultats.filter(r => r.original).map(r => r.url);
  assert.ok(orig.includes("https://www.izac.fr/polo-marine-123.html"), "original Izac : " + orig.join());
  assert.ok(!rec.resultats.some(r => /pinterest/.test(r.url)));
  assert.strictEqual(rec.produit.marqueProbable, "Izac");
  assert.ok(Object.keys(w.props).some(k => /^VISION_N_/.test(k) && w.props[k] === "1"), "compteur Vision");
});

test("Brave : relais quand SerpApi est vide (2 requetes), complement sinon (1), plafond mensuel", () => {
  const base = routeurBase();
  const pageBrave = {web: {results: [
    {title: "Ballerines <strong>homme</strong> cuir verni", url: "https://www.boutique.fr/ballerines", profile: {name: "Boutique"}, thumbnail: {src: "https://img/b.jpg"}},
    {title: "Pin", url: "https://www.pinterest.fr/pin/1"},
    {title: "Mocassins homme verni", url: "https://shop2.fr/products/moc", profile: {name: "Shop2"}}]}};
  const imagesBrave = {results: [{title: "Mocassins homme verni", url: "https://shop2.fr/products/moc", source: "shop2.fr", thumbnail: {src: "https://img/m.jpg"}},
    {title: "Derbies homme vernies", url: "https://shop3.fr/p/derby", source: "shop3.fr", thumbnail: {src: "https://img/d.jpg"}},
    {title: "Pin", url: "https://www.pinterest.fr/pin/2", thumbnail: {src: "https://img/p.jpg"}}]};
  const routeur = (url, p) => /api\.search\.brave\.com\/res\/v1\/images/.test(url) ? [200, imagesBrave]
    : /api\.search\.brave\.com/.test(url) ? [200, pageBrave]
    : /serpapi\.com\/account/.test(url) ? [200, {total_searches_left: 0}] : base(url, p);
  const w = monde(routeur);
  w.props.BRAVE_API_KEY = "b";
  const p = Object.assign({}, PRODUIT, {image: "", genre: "homme", requete2: "ballerines homme"});
  const rec = w.ctx.handle({key: "k", fn: "trouver", args: [p, null]}).result;
  const appelsB = w.appels.filter(a => /api\.search\.brave\.com/.test(a.url));
  assert.ok(appelsB.every(a => /homme/.test(decodeURIComponent(a.url))), "genre ajoute aux requetes Brave");
  assert.strictEqual(appelsB.length, 3, "SerpApi vide : requete + requete2 (images) + Zalando/Veepee");
  assert.ok(/site:zalando\.fr OR site:zalando-prive\.fr OR site:veepee\.fr OR site:vinted\.fr/.test(decodeURIComponent(appelsB[2].url)), "Zalando, Zalando Prive, Veepee");
  assert.ok(!w.appels.some(a => /serpapi\.com\/search/.test(a.url)), "aucun appel SerpApi payant");
  const b = rec.resultats.find(r => /boutique\.fr/.test(r.url));
  assert.ok(b && b.titre === "Ballerines homme cuir verni" && b.origine === "brave" && b.image, JSON.stringify(b));
  assert.ok(!rec.resultats.some(r => /pinterest/.test(r.url)), "Pinterest filtre");
  assert.ok(/\/images\/search/.test(appelsB[1].url), "2e requete Brave = images");
  const moc = rec.resultats.find(r => /shop2/.test(r.url)), der = rec.resultats.find(r => /shop3/.test(r.url));
  assert.ok(moc && moc.image === "https://img/m.jpg", "photo completee par la recherche d'images " + JSON.stringify(moc));
  assert.ok(der && der.image === "https://img/d.jpg", "fiche trouvee par images");
  const cle = Object.keys(w.props).find(k => /^BRAVE_N_/.test(k));
  assert.strictEqual(w.props[cle], "3");
  w.props[cle] = String(w.ctx.BRAVE_MOIS_MAX);
  const r2 = w.ctx.handle({key: "k", fn: "trouver", args: [Object.assign({}, p, {requete: "autre jean"}), null]}).result;
  assert.strictEqual(w.appels.filter(a => /api\.search\.brave\.com/.test(a.url)).length, 3, "plafond : plus d'appel");
  assert.ok(r2.notes.some(n => /plafond mensuel/.test(n)), r2.notes.join(" | "));
  const w2 = monde(routeurBase());
  w2.props.BRAVE_API_KEY = "b";
  w2.ctx.handle({key: "k", fn: "trouver", args: [p, null]});
  assert.strictEqual(w2.appels.filter(a => /api\.search\.brave\.com/.test(a.url)).length, 3, "SerpApi ok : Brave fait la 2e requete (images) a la place de Shopping 2, + Zalando/Veepee");
  assert.strictEqual(w2.appels.filter(a => /serpapi\.com\/search/.test(a.url)).length, 2, "photo : Lens + Shopping = 2 credits");
});

test("titres de presse -> 2e requete Shopping avec le vrai nom de l'article ; 6 pages presse au plus", () => {
  const base = routeurBase({gemini: (p, outils, t) => {
    if (p.response_format && /meme photo :/.test(t)) return gem(JSON.stringify({marque: "Dries Van Noten", modele: "ballerines", confiance: "moyenne", requete: "ballerines Dries Van Noten homme cuir verni noir"}));
    return null;
  }});
  const presse = Array.from({length: 10}, (_, i) => ({title: "Bad Bunny wears ballet flats " + i, link: "https://mag" + i + ".com/a", source: "Mag " + i}));
  const w = monde((url, p, o) => url.indexOf("engine=google_lens") >= 0 && /exact_matches/.test(url) ? [200, {exact_matches: presse}] : base(url, p, o));
  w.ctx.SERP_TENUE = 3; // sans Vision : Lens exact
  w.props.BRAVE_API_KEY = "b";
  const prod = Object.assign({}, PRODUIT, {marque: "", url: "", image: "", nom: "chaussures vernies", categorie: "chaussures", genre: "homme",
    requete: "chaussures vernies brides croisees", requete2: "chaussures plates vernies noires"});
  const photo = {data: "eA==", type: "image/jpeg"};
  const rec = w.ctx.handle({key: "k", fn: "trouver", args: [prod, photo, photo]}).result;
  const qs = w.appels.filter(a => /images\/search/.test(a.url)).map(a => decodeURIComponent(a.url.match(/[?&]q=([^&]*)/)[1]).replace(/\+/g, " "));
  assert.ok(qs.some(q => /^ballerines homme cuir verni noir/.test(q)), "2e requete (Brave images) = nom tire des titres, sans la marque : " + qs.join(" / "));
  assert.ok(!qs.some(q => /chaussures plates vernies/.test(q)), "requete2 de la photo remplacee");
  assert.ok(rec.resultats.filter(r => r.exact && !(r.prix > 0)).length <= 6, "pages presse limitees");
});

test("marque probable : photo reprise par la presse -> recherche ciblee -> lookbook de la marque = original", () => {
  const base = routeurBase({gemini: (p, outils, t) => {
    if (p.response_format && /meme photo :/.test(t)) return gem(JSON.stringify({marque: "Golf le Fleur", modele: "pull col V torsade", confiance: "haute"}));
    if (p.response_format && /Candidats/.test(t)) {
      const lignes = t.split("\n").filter(l => /^\d+\. /.test(l));
      return gem(JSON.stringify({resultats: lignes.map((l, i) => /Knitwear collection/.test(l) ? {i, marque: "Golf le Fleur", garder: true, memeArticle: false, similarite: 6, qualite: 7, qualiteConnue: false, raison: "liste", livreLu: "oui", liste: true}
        : /polo shirt/.test(l) ? {i, marque: "Golf le Fleur", garder: true, memeArticle: false, similarite: 5, qualite: 7, qualiteConnue: false, raison: "autre modele", livreLu: "oui"}
        : /golf le fleur/i.test(l)
        ? {i, marque: "Golf le Fleur", garder: false, memeArticle: false, similarite: 9, qualite: 7, qualiteConnue: false, raison: "lookbook", livreLu: "inconnu"}
        : /vogue/i.test(l) ? {i, marque: "", garder: false, memeArticle: false, similarite: 10, qualite: 0, qualiteConnue: false, raison: "presse", livreLu: "non"}
        : /SSENSE/i.test(l) ? {i, marque: "Bode", garder: true, memeArticle: false, similarite: 7, qualite: 5, qualiteConnue: false, raison: "presse ?", livreLu: "oui", presse: true}
        : /shopbop/i.test(l) ? {i, marque: "Wales Bonner", garder: true, memeArticle: false, similarite: 7, qualite: 5, qualiteConnue: false, raison: "presse ?", livreLu: "oui", presse: true}
        : /gq|BHMA/i.test(l) ? {i, marque: "Golf le Fleur", garder: true, memeArticle: true, similarite: 10, qualite: 0, qualiteConnue: false, raison: "presse", livreLu: "non", presse: true}
        : {i, marque: "Fred Perry", garder: true, memeArticle: true, similarite: 9, qualite: 6, qualiteConnue: false, raison: "cricket", livreLu: "oui"}), conseil: ""}));
    }
    return null;
  }});
  const prod = Object.assign({}, PRODUIT, {marque: "", url: "", image: "", nom: "pull blanc casse", categorie: "pull"});
  const special = (url) => {
    if (url.indexOf("engine=google_lens") >= 0 && /exact_matches/.test(url)) return [200, {exact_matches: [
      {title: "Tyler, The Creator en 13 looks", link: "https://www.vogue.fr/tyler", source: "Vogue"},
      {title: "Tyler's favorite cap", link: "https://www.gq.com/tyler", source: "GQ"},
      {title: "Tyler wears Le Fleur knit", link: "https://www.shopbop.com/lefleur", source: "Shopbop"},
      {title: "Tyler en tricot Le Fleur", link: "https://www.tovima.gr/2026/12/02/lifestyle/tyler", source: "TO BHMA"},
      {title: "Le Fleur knit vest", link: "https://www.ssense.com/fr/product/le-fleur/knit/123456", source: "SSENSE"}]}];
    if (url.indexOf("gq.com") >= 0) return [200, "<html><title>Tyler</title><p>article</p></html>"];
    if (url.indexOf("tovima.gr") >= 0 || url.indexOf("ssense.com") >= 0) return [403, "bloque"];
    if (url.indexOf("shopbop.com") >= 0) return [200, '<meta property="og:type" content="product">'];
    if (url.indexOf("engine=google_lens") >= 0) return [200, {visual_matches: [
      {title: "Fred Perry Cable Knit", link: "https://www.careofcarl.fr/fp", source: "Care of Carl"}]}];
    if (url.indexOf("engine=google&") >= 0) return [200, {organic_results: [
      {title: "A Knit By - le FLEUR*", link: "https://golflefleur.com/blogs/catalog/a-knit-by", source: "Golf le Fleur"},
      {title: "Knitwear collection", link: "https://golflefleur.com/collections/knit", source: "Golf le Fleur"},
      {title: "Le Fleur polo shirt", link: "https://golflefleur.com/products/polo", source: "Golf le Fleur"}]}];
    return null;
  };
  const w = monde((url, p, o) => special(url) || base(url, p, o));
  w.ctx.SERP_TENUE = 3; // sans Vision ni Brave : Lens exact + recherche de la marque par SerpApi
  const photo = {data: "eA==", type: "image/jpeg"};
  const rec = w.ctx.handle({key: "k", fn: "trouver", args: [prod, photo, photo]}).result;
  assert.ok(!rec.error, JSON.stringify(rec).slice(0, 300));
  assert.strictEqual(rec.produit.marqueProbable, "Golf le Fleur");
  assert.ok(rec.sources.some(s => /Google « Golf le Fleur pull col V torsade »/.test(s)), rec.sources.join(" ; "));
  const orig = rec.resultats.filter(r => r.original).map(r => r.url);
  assert.strictEqual(orig.join(), "https://golflefleur.com/blogs/catalog/a-knit-by", "seul le lookbook est l'original : " + orig);
  assert.ok(rec.resultats.find(r => /golflefleur/.test(r.url)).garder, "jamais ecarte");
  assert.ok(!rec.resultats.find(r => /collections\/knit/.test(r.url)).garder, "page de liste retiree");
  assert.ok(!rec.resultats.find(r => /products\/polo/.test(r.url)).garder, "autre modele de la marque (recherche ciblee) retire");
  const gq = rec.resultats.find(r => /gq\.com/.test(r.url));
  assert.ok(gq && !gq.garder && !gq.original && gq.presse, "photo de presse sans prix retiree");
  const v = w.ctx.handle({key: "k", fn: "verifier", args: [rec.id]}).result;
  const gq2 = v.resultats.find(r => /gq\.com/.test(r.url)), sb = v.resultats.find(r => /shopbop/.test(r.url));
  assert.ok(!gq2.garder && gq2.presse, "article lu sans prix ni produit : reste cache");
  assert.ok(sb.garder && !sb.presse, "fiche produit reconnue apres lecture : la boutique revient");
  const tv = v.resultats.find(r => /tovima/.test(r.url)), ss = v.resultats.find(r => /ssense/.test(r.url));
  assert.ok(!tv || (!tv.garder && tv.presse), "article illisible : reste cache " + JSON.stringify(tv));
  assert.ok(ss && ss.garder && !ss.presse, "fiche produit illisible (URL produit) : revient");
});

test("relais Brave : autre genre, pages de categorie, un seul original", () => {
  const w = monde(routeurBase());
  const prod = {genre: "homme", nom: "polo manches longues", requete: "polo manches longues bleu marine", categorie: "polo", couleur: "bleu marine", marqueProbable: "Izac"};
  const c = (titre, url, extra) => Object.assign({titre, url, origine: "brave"}, extra || {});
  assert.ok(w.ctx.mauvaisGenre_(c("Pull torsade blanc femme", "https://laredoute.fr/p/1"), prod));
  assert.ok(w.ctx.mauvaisGenre_(c("Polo enfant rayures", "https://boboli.fr/x"), prod));
  assert.ok(!w.ctx.mauvaisGenre_(c("Polo homme marine", "https://izac.fr/x"), prod));
  assert.ok(!w.ctx.mauvaisGenre_(c("Pull femme", "https://x.fr/a", {exact: true}), prod), "photo exacte gardee");
  assert.ok(w.ctx.pageCategorie_(c("Polos Bleu Marine Homme - Eden Park", "https://eden-park.com/fr/polos-bleu")));
  assert.ok(w.ctx.pageCategorie_(c("Polo manches longues Homme | IZAC – Page 2", "https://izac.fr/x")));
  assert.ok(w.ctx.pageCategorie_(c("Boutique de mode en ligne : Zalando", "https://www.zalando.fr/")));
  assert.ok(!w.ctx.pageCategorie_(c("Polo uni marine – IZAC", "https://izac.fr/products/polo-uni")));
  assert.ok(!w.ctx.pageCategorie_(c("Polos marine", "https://x.fr/a", {prix: 30})), "avec prix : gardee");
  const o = (titre, extra) => Object.assign({titre, marque: "Izac", original: true, similarite: 10}, extra || {});
  let r = w.ctx.sansDoublons_([o('Polo manches longues marine "Derby"'), o('Polo manches longues marine "Calix" – IZAC'), o('Polo manches longues "Roni"')], prod);
  assert.strictEqual(r.filter(x => x.original).length, 0, "3 modeles differents : on ne devine pas");
  assert.ok(r.every(x => x.similarite === 9));
  r = w.ctx.sansDoublons_([o('Polo Derby marine IZAC', {exact: true}), o('Polo manches longues marine "Derby" boutique B', {prix: 35}), o('Polo "Calix"')], prod);
  assert.deepStrictEqual(r.filter(x => x.original).map(x => x.titre).join(" / "), 'Polo Derby marine IZAC / Polo manches longues marine "Derby" boutique B');
  r = w.ctx.sansDoublons_([o('Polo "Derby"'), o('Polo Derby marine')], prod);
  assert.strictEqual(r.filter(x => x.original).length, 2, "meme modele dans deux boutiques");
});

test("un compte SerpApi par personne : le compte 2 a sa cle et son quota, jamais celle du compte 1", () => {
  const w = monde(routeurBase());
  w.props.SERPAPI_KEY_2 = "fille";
  w.ctx.handle({key: "k", fn: "trouver", args: [PRODUIT, null], compte: 2});
  const serp = w.appels.filter(a => /serpapi\.com/.test(a.url));
  assert.ok(serp.length && serp.every(a => /api_key=fille/.test(a.url)), serp.map(a => a.url).join("\n"));
  assert.ok(w.props.SERP_RESTE_2 !== undefined, "quota du compte 2 a part");
  const w2 = monde(routeurBase());
  const r = w2.ctx.handle({key: "k", fn: "trouver", args: [PRODUIT, null], compte: 2}).result;
  assert.ok(!w2.appels.some(a => /serpapi\.com/.test(a.url)), "compte 2 sans cle : jamais la cle du compte 1");
  assert.ok(r.notes.some(n => /pas de cl/.test(n)), r.notes.join(" | "));
  const w3 = monde(routeurBase());
  w3.props.SERPAPI_KEY_2 = "fille";
  w3.ctx.handle({key: "k", fn: "trouver", args: [PRODUIT, null]});
  assert.ok(w3.appels.filter(a => /serpapi\.com/.test(a.url)).every(a => /api_key=s(&|$)/.test(a.url)), "par defaut : compte 1");
});

test("doublons : meme photo reprise par plusieurs sites -> une tuile, 3 originaux max", () => {
  const w = monde(routeurBase());
  const o = (titre, marque, extra) => Object.assign({titre, marque, exact: true, original: true}, extra || {});
  const r = w.ctx.sansDoublons_([o("DRIES VAN NOTEN ニット Tyler, The Creator R8242809", "Dries Van Noten"),
    o("HOT ! DRIES VAN NOTEN ニット Tyler, The Creator O79948594", "Dries Van Noten"),
    o("A Knit By", "Golf le Fleur"), o("Le Fleur cardigan", "Golf le Fleur"), o("Le Fleur knit vest", "Golf le Fleur"),
    {titre: "Pull Superdry Homme", marque: "Superdry"}, {titre: "Pull Superdry Homme", marque: "Superdry"}]);
  assert.strictEqual(r.length, 4, r.map(x => x.titre).join(" / "));
  assert.strictEqual(r.filter(x => x.original).length, 2);
  const p = w.ctx.sansDoublons_([o("Angelina Jolie steps out in NYC", "Mansur Gavriel"),
    o("Angelina Jolie waves to fans", "Mansur Gavriel"), o("Jolie camel coat look", "Mansur Gavriel"),
    o("Mansur Gavriel Cloud Coat", "Mansur Gavriel", {prix: 650}), o("Cloud Coat camel", "Mansur Gavriel", {prix: 590})]);
  assert.strictEqual(p.length, 3, "une seule photo sans prix + 2 offres : " + p.map(x => x.titre).join(" / "));
});

test("analyse photo : « sans manches » reverifie, retire si le 2e modele voit des manches", () => {
  const w = monde(routeurBase({gemini: (p, outils, t) => {
    if (p.response_format && /a-t-il des manches/.test(t)) return gem(JSON.stringify({manches: "longues"}));
    if (p.response_format && /ARTICLE|photo/.test(t)) return gem(JSON.stringify(Object.assign({}, PRODUIT_IA, {marque: "",
      nom: "Pull sans manches col V tresse", categorie: "pull", requete: "pull sans manches col v torsade blanc homme", details: ["Sans manches", "Col V"]})));
    return null;
  }}));
  const o = w.ctx.handle({key: "k", fn: "analyser", args: [{photo: {data: "eA==", type: "image/jpeg"}}]}).result;
  assert.strictEqual(o.nom, "Pull col V tresse");
  assert.strictEqual(o.requete, "pull col v torsade blanc homme");
  assert.strictEqual(o.details.join("|"), "Col V");
});

test("classement : le modele original vendu ailleurs est garde et marque, jamais ecarte", () => {
  const w = monde(routeurBase({gemini: (p, outils, t) => p.response_format && /Candidats/.test(t)
    ? gem(JSON.stringify({resultats: [
        {i: 0, marque: "Subdued", garder: false, memeArticle: true, similarite: 9, qualite: 7, qualiteConnue: true, raison: "le meme", livreLu: "oui"},
        {i: 1, marque: "Asos", garder: false, memeArticle: false, similarite: 2, qualite: 4, qualiteConnue: false, raison: "autre type", livreLu: "non"}], conseil: ""}))
    : null}));
  const rec = w.ctx.handle({key: "k", fn: "trouver", args: [PRODUIT, null]}).result;
  assert.strictEqual(rec.resultats[0].original, true);
  assert.strictEqual(rec.resultats[0].garder, true);
  assert.strictEqual(rec.resultats[0].similarite, 10);
  assert.strictEqual(rec.resultats[1].garder, false, "un autre type reste ecarte");
  const schema = JSON.stringify(w.appels.find(a => a.payload && a.payload.response_format && /Candidats/.test(JSON.stringify(a.payload.input))).payload.response_format);
  assert.ok(/memeArticle/.test(schema) && !/ou le meme article que la reference/.test(schema));
});

test("analyser photo : modele vision d'abord, piece + photo entiere, pas de detail suppose", () => {
  const w = monde(routeurBase());
  w.ctx.handle({key: "k", fn: "analyser", args: [{texte: "pull col V torsade", photo: {data: "piece", type: "image/jpeg"}, contexte: {data: "entiere", type: "image/jpeg"}}]});
  const p = w.appels.find(a => a.payload && a.payload.model).payload;
  assert.strictEqual(p.model, "gemini-3.5-flash-lite", "modele rapide d'abord (3.8 Flash trop lent le 03/12)");
  assert.strictEqual(p.generation_config.thinking_level, "low", "un peu plus de reflexion pour les photos");
  const imgs = p.input.filter(x => x.type === "image").map(x => x.data);
  assert.strictEqual(imgs.join(), "piece,entiere");
  assert.ok(/clairement visible/.test(p.system_instruction) && /Deux images/.test(JSON.stringify(p.input)));
  const w2 = monde(routeurBase());
  w2.ctx.handle({key: "k", fn: "analyser", args: [{texte: "jean droit brut"}]});
  const p2 = w2.appels.find(a => a.payload && a.payload.model).payload;
  assert.strictEqual(p2.model, "gemini-3.5-flash-lite", "sans photo : le modele rapide");
  assert.strictEqual(p2.generation_config.thinking_level, "minimal");
});

test("diagnostic : nombre d'articles et champs du premier", () => {
  const w = monde(routeurBase());
  const l = w.ctx.handle({key: "k", fn: "testerSources"}).result.join("\n");
  assert.ok(/"nb":2/.test(l) && /"champs":"title,product_link,source,extracted_price/.test(l), l);
});

test("Lens : Pinterest, Instagram et blogs ecartes", () => {
  const {ctx} = monde(routeurBase());
  const l = ctx.lireLens_({visual_matches: [
    {title: "Epingle", link: "https://www.pinterest.fr/pin/1", source: "Pinterest"},
    {title: "Post", link: "https://www.instagram.com/p/1", source: "Instagram"},
    {title: "Blog", link: "https://mode.blogspot.com/2026/jean", source: "Blog"},
    {title: "Jean droit", link: "https://www.arket.com/fr/p/1", source: "Arket"}]});
  assert.strictEqual(l.map(c => c.marchand).join(), "Arket");
});

test("livreLuUrl_ : sites luxembourgeois reconnus", () => {
  const {ctx} = monde(routeurBase());
  ["https://www.zara.com/lu/fr/jean-p1.html", "https://www2.hm.com/fr_lu/productpage.1.html", "https://shop.mango.com/lu-fr/jean",
    "https://www.boutique.lu/p/1", "https://shop.example.com/p?country=LU"].forEach(u => assert.ok(ctx.livreLuUrl_(u), u));
  ["https://www.asos.com/fr/jean/1", "https://www.example.com/lunettes", "https://lu.example.com/p", "https://www.example.lux.com/"]
    .forEach(u => assert.ok(!ctx.livreLuUrl_(u), u));
});

test("classer : plus d'enseignes inconnues que LU_MAPS_MAX -> plafond + note", () => {
  const w = monde(routeurBase({gemini: (p, outils, t) => {
    if (!(p.response_format && /Candidats/.test(t))) return null;
    const n = (t.match(/^\d+\. /gm) || []).length, res = [];
    for (let i = 0; i < n; i++) res.push({i, marque: "Marque" + i, garder: true, similarite: 7, qualite: 6, qualiteConnue: false, raison: ""});
    return gem(JSON.stringify({resultats: res, conseil: ""}));
  }}));
  const cands = [0, 1, 2, 3, 4].map(i => ({titre: "Jean " + i, url: "https://x" + i + ".com/p", prix: 40, devise: "EUR", origine: "shopping"}));
  const rec = w.ctx.handle({key: "k", fn: "classer", args: [PRODUIT, {candidats: cands}]}).result;
  assert.strictEqual(w.appels.filter(a => /google_maps/.test(a.url)).length, 3);
  assert.ok(rec.notes.some(n => /2 enseigne/.test(n)), JSON.stringify(rec.notes));
});

test("classer : avec recherche Gemini (veille) -> une seule requete pour les magasins LU", () => {
  const w = mondeG3();
  const rec = w.ctx.handle({key: "k", fn: "classer", args: [PRODUIT, RECOLTE]}).result;
  assert.strictEqual(w.appels.filter(a => /google_maps/.test(a.url)).length, 0);
  assert.strictEqual(w.appels.filter(a => a.payload && /magasin physique/.test(JSON.stringify(a.payload))).length, 1);
  assert.ok(/Cloche/.test(rec.resultats[0].lu.lieux));
});

test("veille : pas de recherche Gemini gratuite -> nouveautes via SerpApi Google, resumees", () => {
  const w = monde(routeurBase());
  const e = w.ctx.handle({key: "k", fn: "veille"}).result;
  assert.ok(!w.props.RECHERCHE_G3);
  assert.strictEqual(e.config.modeleRecherche, undefined);
  assert.strictEqual(e.veille.nouveautes.length, 1);
  assert.strictEqual(w.appels.filter(a => /engine=google&/.test(a.url)).length, 2);
  assert.ok(w.appels.some(a => /engine=google&/.test(a.url) && /tbs=qdr%3Am/.test(a.url)));
  assert.strictEqual(e.veille.vue, false);
  assert.strictEqual(e.veille.alertes.length, 0, JSON.stringify(e.veille.alertes));
  assert.ok(e.veille.sondes.some(s => s.quoi === "SerpApi" && s.ok));
  const e2 = w.ctx.handle({key: "k", fn: "veilleVue"}).result;
  assert.strictEqual(e2.veille.vue, true);
});

test("veille : Gemini 3 obtient la recherche gratuite -> bascule et alerte", () => {
  const w = monde(routeurBase({gemini: (p, outils, t) => outils === "google_search" && p.model === "gemini-3.8-flash" ? gem("Il pleut.") : null}));
  const e = w.ctx.handle({key: "k", fn: "veille"}).result;
  assert.strictEqual(w.props.RECHERCHE_G3, "gemini-3.8-flash");
  assert.strictEqual(e.config.modeleRecherche, "gemini-3.8-flash");
  assert.ok(e.veille.alertes.some(a => /maintenant la recherche/.test(a)));
  assert.strictEqual(w.appels.filter(a => /engine=google&/.test(a.url)).length, 0, "plus besoin de SerpApi pour la veille");
});

test("veille : plus aucun modele Gemini ne repond -> alerte", () => {
  const w = monde(routeurBase({gemini: () => [404, {error: {message: "not found"}}]}));
  const e = w.ctx.handle({key: "k", fn: "veille"}).result;
  assert.ok(e.veille.alertes.some(a => /Aucun modele Gemini/.test(a)), JSON.stringify(e.veille.alertes));
});

test("pas de limite quotidienne (0)", () => {
  const w = monde(routeurBase());
  w.props.RECHERCHES_JOUR = "2026-12-01|500";
  assert.ok(!/limite/.test(w.ctx.handle({key: "k", fn: "analyser", args: [{texte: "jean"}]}).error || ""));
});

test("infosPage_ : ProductGroup, lowPrice, rupture", () => {
  const {ctx} = monde(routeurBase());
  const i = ctx.infosPage_('<script type="application/ld+json">[{"@type":"ProductGroup","name":"Pull &amp; co","brand":"Arket",' +
    '"hasVariant":[{"@type":"Product","offers":{"@type":"AggregateOffer","lowPrice":"59","priceCurrency":"eur","availability":"https://schema.org/OutOfStock"}}]}]</script>');
  assert.strictEqual(i.nom, "Pull & co");
  assert.strictEqual(i.marque, "Arket");
  assert.strictEqual(i.prix, 59);
  assert.strictEqual(i.devise, "EUR");
  assert.strictEqual(i.rupture, true);
});

test("jsonLibre_ : texte autour, accolades dans les chaines", () => {
  const {ctx} = monde(routeurBase());
  assert.deepStrictEqual(JSON.parse(JSON.stringify(ctx.jsonLibre_('Voila {"a":"x}y","b":[1]} fin.'))), {a: "x}y", b: [1]});
  assert.strictEqual(ctx.jsonLibre_("rien"), null);
});

test("prix : extrait Brave (site ferme aux robots) et doublon qui apporte le prix", () => {
  const {ctx} = monde(routeurBase());
  assert.strictEqual(ctx.prixDansTexte_("Pull torsade. 29,99 € Livraison offerte dès 50 €"), 29.99);
  assert.strictEqual(ctx.prixDansTexte_("Livraison gratuite dès 49 € ! Pull col V 35,99€"), 35.99);
  assert.strictEqual(ctx.prixDansTexte_("<b>19,00</b>&nbsp;€"), 19);
  assert.strictEqual(ctx.prixDansTexte_("Pull 100% laine"), 0);
  const w = ctx.lireBrave_({web: {results: [{title: "Pull col V", url: "https://www.laredoute.fr/ppdp/prod-1.aspx", description: "Pull homme. Prix : 35,99 €"}]}});
  assert.strictEqual(w[0].prix, 35.99);
  const d = ctx.dedoublonne_([
    {titre: "Pull A", marchand: "x", url: "https://x.fr/p/1", prix: 0, image: "https://x.fr/a.jpg"},
    {titre: "Pull A", marchand: "x", url: "https://x.fr/p/1", prix: 42, devise: "EUR", image: ""}], {});
  assert.strictEqual(d.length, 1);
  assert.strictEqual(d[0].prix, 42);
  assert.strictEqual(d[0].image, "https://x.fr/a.jpg");
  // page de resultats eBay (meme avec un prix) : jamais une fiche, donc jamais l'original
  assert.strictEqual(ctx.pageCategorie_({url: "https://www.ebay.fr/b/Golf-Wang-T-shirts-pour-homme/15687/bn_7023", origine: "brave", prix: 35.99, titre: "Golf wang dans t-shirts pour homme | eBay"}), true);
  assert.strictEqual(ctx.pageCategorie_({url: "https://www.ebay.fr/itm/1234567890", origine: "brave", prix: 120, titre: "Pull Golf Wang"}), false);
});

test("Lens vide : un 2e essai sans cache", () => {
  const base = routeurBase();
  let nLens = 0;
  const w = monde((url, p, o) => {
    if (url.indexOf("engine=google_lens") >= 0) {
      nLens++;
      if (nLens === 1) return [200, {error: "Google Lens hasn't returned any results for this query."}];
      assert.ok(/no_cache=true/.test(url), "2e essai sans cache");
      return [200, {visual_matches: [{title: "Fred Perry Cable Knit", link: "https://www.careofcarl.fr/fp", source: "Care of Carl"}]}];
    }
    return base(url, p, o);
  });
  const photo = {data: "eA==", type: "image/jpeg"};
  const rec = w.ctx.handle({key: "k", fn: "trouver", args: [Object.assign({}, PRODUIT, {image: ""}), photo, photo]}).result;
  assert.strictEqual(nLens, 2);
  assert.ok(rec.sources.some(s => /Lens 2e essai \(1\)/.test(s)), rec.sources.join(" ; "));
  // 2 fois vide : pas de resultat (demande du user), erreur claire
  const w2 = monde((url, p, o) => url.indexOf("engine=google_lens") >= 0 ? [200, {error: "Google Lens hasn't returned any results for this query."}] : base(url, p, o));
  const r2 = w2.ctx.handle({key: "k", fn: "trouver", args: [Object.assign({}, PRODUIT, {image: ""}), photo, photo]});
  assert.ok(/Google Lens n'a rien renvoy/.test(r2.error || ""), JSON.stringify(r2).slice(0, 200));
});

test("Lens de secours SearchApi : SerpApi Lens vide ou sans quota", () => {
  const base = routeurBase();
  const photo = {data: "eA==", type: "image/jpeg"};
  let n2 = 0;
  const r2 = (url, p, o) => {
    if (url.indexOf("searchapi.io") >= 0) {
      n2++;
      assert.ok(/engine=google_lens/.test(url) && /search_type=visual_matches/.test(url));
      return [200, {visual_matches: [{title: "Pull torsade ecru", link: "https://www.zalando.fr/p1", source: "Zalando",
        price: "39,95 €", extracted_price: 39.95, thumbnail: "https://img.fr/a.jpg", stock_information: "En stock"}]}];
    }
    if (url.indexOf("engine=google_lens") >= 0) return [200, {error: "Google Lens hasn't returned any results for this query."}];
    return base(url, p, o);
  };
  const w = monde(r2);
  w.props.SEARCHAPI_KEY = "s";
  const rec = w.ctx.handle({key: "k", fn: "trouver", args: [Object.assign({}, PRODUIT, {image: ""}), photo, photo]}).result;
  assert.ok(rec, "pas d'erreur grace au secours");
  assert.strictEqual(n2, 1);
  assert.ok(rec.sources.some(s => /Lens secours \(1\)/.test(s)), rec.sources.join(" ; "));
  assert.strictEqual(w.props.LENS2_N, "1");
  const l = w.ctx.lireLens2_({visual_matches: [{title: "A", link: "https://x.fr/a", source: "X", price: "$14", extracted_price: 14}]});
  assert.strictEqual(l[0].prixOrigine, "14 USD");
  // plafond atteint : pas d'appel, erreur « relance » comme avant
  const w3 = monde(r2);
  w3.props.SEARCHAPI_KEY = "s"; w3.props.LENS2_N = "100";
  const before = n2;
  const e3 = w3.ctx.handle({key: "k", fn: "trouver", args: [Object.assign({}, PRODUIT, {image: ""}), photo, photo]});
  assert.strictEqual(n2, before);
  assert.ok(/Google Lens n'a rien renvoy/.test(e3.error || ""));
});

test("verification : une adresse introuvable ne fait pas rouvrir les pages une par une", () => {
  const w = monde(url => /introuvable/.test(url) ? "DNS" : [200, "<html>ok</html>"]);
  const urls = ["https://a.fr/1", "https://b.fr/2", "https://introuvable.zz/3", "https://c.fr/4", "https://d.fr/5", "https://e.fr/6", "https://f.fr/7", "https://g.fr/8"];
  const r = w.ctx.fetchTous_(urls);
  assert.strictEqual(r.length, 8);
  assert.strictEqual(r[2].code, -1);
  assert.strictEqual(r[0].code, 200);
  assert.strictEqual(r[7].code, 200);
  assert.ok(w.lots.length <= 7, "lots : " + w.lots.length); // coupe en deux, pas 8 appels un par un
});

test("page illisible sans photo ni texte, adresse en codes : pas d'article devine, demande une capture", () => {
  let gem = 0;
  const w = monde(url => { if (/generativelanguage/.test(url)) gem++; return [200, "<html>ok</html>"]; });
  const r = w.ctx.handle({key: "k", fn: "analyser", args: [{url: "https://www.zalando-prive.fr/campaigns/ZZO4T4K/articles/ZZO3EEK00-Q00"}]});
  assert.ok(/ferme aux robots/.test(r.error || ""), JSON.stringify(r).slice(0, 300));
  assert.strictEqual(gem, 0);
});

test("app : le script de index.html se compile (une apostrophe mal placee bloquait toute l'app)", () => {
  const html = require("fs").readFileSync(require("path").join(__dirname, "..", "index.html"), "utf8");
  const blocs = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]);
  assert.ok(blocs.length > 0);
  blocs.forEach(js => new (require("vm").Script)(js));
});

test("originaux : au-dela de 3, retires (pas rabattus dans les dupes), ceux avec prix d'abord", () => {
  const w = monde(() => [200, "ok"]);
  const res = [1, 2, 3, 4, 5].map(i => ({titre: "Echarpe modele " + "abcde"[i - 1] + " laine", marque: "Boss" + i, original: true, prix: i >= 4 ? 50 : 0, url: "https://s" + i + ".fr/x"}))
    .concat([{titre: "Echarpe noire", marque: "Zara", prix: 20, url: "https://zara.com/e"}]);
  const r = w.ctx.sansDoublons_(res);
  const o = r.filter(x => x.original);
  assert.strictEqual(o.length, 3);
  assert.ok(o.some(x => x.prix === 50) && o.filter(x => x.prix === 50).length === 2, "les 2 avec prix gardes");
  assert.strictEqual(r.length, 4, "2 originaux de trop retires, pas rabattus");
});

test("photos : reference au logo visible -> autre logo 3 au plus, sans logo 5 au plus", () => {
  const w = monde(() => [200, "ok"]);
  const res = [0, 1, 2].map(i => ({titre: "Echarpe " + i, garder: true, similarite: 9, url: "https://s" + i + ".fr/x"}));
  w.ctx.appliquerVisuel_(res, {vus: [0, 1, 2]}, {notes: [
    {i: 0, similarite: 9, couleurProche: true, memeType: true, memeModele: false, logo: "autre"},
    {i: 1, similarite: 9, couleurProche: true, memeType: true, memeModele: false, logo: "aucun"},
    {i: 2, similarite: 9, couleurProche: true, memeType: true, memeModele: false, logo: "meme"}]});
  assert.deepStrictEqual(res.map(r => r.similarite), [3, 5, 9]);
});

test("verifierFin : extrait Brave qui dit epuise -> carte marquee epuisee, prix garde s'il y en a un", () => {
  const base = routeurBase();
  const w = monde((url, p) => {
    if (url.indexOf("engine=google_lens") >= 0) return [200, {visual_matches: [
      {title: "Hugo Boss echarpe grand logo noir", link: "https://www.asos.com/fr/boss/echarpe/prd/123", source: "ASOS"},
      {title: "Arket echarpe noire laine", link: "https://www.arket.com/fr/p1", source: "Arket"}]}];
    if (url.indexOf("search.brave.com") >= 0) {
      const q = decodeURIComponent(url);
      if (/site:asos\.com/.test(q)) return [200, {web: {results: [{title: "Hugo Boss echarpe grand logo noir | ASOS", url: "https://www.asos.com/fr/boss/echarpe/prd/123", description: "Désolé, cet article est épuisé. Prix : 59,99 €"}]}}];
      return [200, {web: {results: []}}];
    }
    if (url.indexOf("asos.com") >= 0) return [403, ""];
    return base(url, p);
  });
  w.props.BRAVE_API_KEY = "b";
  const rec = w.ctx.handle({key: "k", fn: "trouver", args: [PRODUIT, null]}).result;
  const urls = rec.resultats.filter(c => (c.garder || c.presse) && !c.prixVerifie && c.origine !== "shopping" && c.lienVerifie === undefined).map(c => c.url);
  w.ctx.handle({key: "k", fn: "verifier", args: [rec.id, urls]});
  const fin = w.ctx.handle({key: "k", fn: "verifierFin", args: [rec.id]}).result;
  const asos = fin.resultats.find(x => /asos/.test(x.url));
  assert.strictEqual(asos.enStock, false, JSON.stringify(asos));
  assert.strictEqual(asos.prix, 59.99);
  assert.ok(asos.pageBloquee);
});

test("verifierFin : prix des pages bloquees lu dans l'extrait Brave (4 cartes au plus, compte)", () => {
  const base = routeurBase();
  let qBrave = [];
  const w = monde((url, p) => {
    if (url.indexOf("engine=google_lens") >= 0) return [200, {visual_matches: [
      {title: "Asos Design jean droit brut", link: "https://www.asos.com/fr/jean/123", source: "ASOS"},
      {title: "Arket jean droit", link: "https://www.arket.com/fr/p1", source: "Arket"}]}];
    if (url.indexOf("search.brave.com") >= 0) {
      qBrave.push(decodeURIComponent(url));
      if (/site:asos\.com/.test(decodeURIComponent(url))) return [200, {web: {results: [{title: "Asos Design jean droit brut", url: "https://www.asos.com/fr/jean/123?ref=x", description: "Jean droit. 34,99 € Livraison offerte"}]}}];
      return [200, {web: {results: []}}];
    }
    if (url.indexOf("asos.com") >= 0) return [403, ""];
    return base(url, p);
  });
  w.props.BRAVE_API_KEY = "b";
  const rec = w.ctx.handle({key: "k", fn: "trouver", args: [PRODUIT, null]}).result;
  const urls = rec.resultats.filter(c => (c.garder || c.presse) && !c.prixVerifie && c.origine !== "shopping" && c.lienVerifie === undefined).map(c => c.url);
  w.ctx.handle({key: "k", fn: "verifier", args: [rec.id, urls]});
  const n0 = qBrave.length;
  const fin = w.ctx.handle({key: "k", fn: "verifierFin", args: [rec.id]}).result;
  const asos = fin.resultats.find(x => /asos/.test(x.url));
  assert.strictEqual(asos.prix, 34.99, JSON.stringify(asos));
  assert.ok(asos.prixExtrait);
  assert.ok(qBrave.length - n0 >= 1 && qBrave.length - n0 <= 4, "requetes : " + (qBrave.length - n0));
  assert.ok(qBrave.slice(n0).every(q => /site:/.test(q)));
});

test("site lent (Zalando Prive) : jamais attendu, ni a la lecture ni a la verification", () => {
  let vus = [];
  const w = monde(url => { vus.push(url); return [200, "<html>ok</html>"]; });
  const r = w.ctx.fetchTous_(["https://a.fr/1", "https://www.zalando-prive.fr/campaigns/X/articles/Y", "https://b.fr/2"]);
  assert.strictEqual(r.length, 3);
  assert.strictEqual(r[1], null);
  assert.strictEqual(r[0].code, 200);
  assert.strictEqual(r[2].code, 200);
  const p = w.ctx.lirePage_("https://www.zalando-prive.fr/campaigns/X/articles/Y");
  assert.ok(p.lent && !p.ok);
  assert.ok(!vus.some(u => /zalando-prive/.test(u)), vus.join(" "));
});

test("recherche en deux temps : Lens d'abord, Brave et la suite apres, meme recherche", () => {
  const base = routeurBase();
  let nBrave = 0;
  const w = monde((url, p, o) => {
    if (url.indexOf("search.brave.com") >= 0) { nBrave++; return [200, {web: {results: [{title: "Jean droit brut Kiabi", url: "https://www.kiabi.com/jean-1.html", description: "Jean droit. 19,99 €"}]}, results: []}]; }
    if (url.indexOf("engine=google_lens") >= 0) return [200, {visual_matches: [1, 2, 3, 4, 5].map(i => (
      {title: "Jean droit brut " + i, link: "https://www.boutique" + i + ".fr/jean-" + i, source: "Boutique " + i, thumbnail: "https://img/" + i + ".jpg", price: {extracted_value: 30 + i, currency: "EUR"}}))}];
    return base(url, p, o);
  });
  w.props.BRAVE_API_KEY = "b";
  const photo = {data: "eA==", type: "image/jpeg"};
  const r1 = w.ctx.handle({key: "k", fn: "trouver", args: [Object.assign({}, PRODUIT, {image: ""}), photo, null, true]}).result;
  assert.ok(r1 && r1.id, JSON.stringify(r1).slice(0, 200));
  assert.strictEqual(r1.suite, true);
  assert.strictEqual(nBrave, 0, "pas de Brave en 1re phase");
  const r2 = w.ctx.handle({key: "k", fn: "suite", args: [r1.id, photo]}).result;
  assert.ok(r2, "suite rendue");
  assert.strictEqual(r2.id, r1.id);
  assert.ok(!r2.suite);
  assert.ok(nBrave > 0, "Brave en 2e phase");
  assert.ok(r2.sources.some(s => /Lens/.test(s)) && r2.sources.some(s => /Brave/.test(s)), r2.sources.join(" ; "));
  const db = JSON.parse(Object.values(w.fichiers).filter(f => f.nom === "db.json")[0].contenu);
  assert.strictEqual(db.recherches.filter(x => x.id === r1.id).length, 1);
  // trop peu d'articles en 1re phase : tout d'un coup, pas de suite
  const w2 = monde(base);
  const r3 = w2.ctx.handle({key: "k", fn: "trouver", args: [Object.assign({}, PRODUIT, {image: ""}), photo, null, true]}).result;
  assert.ok(r3 && !r3.suite);
});

test("arriere-plan : app quittee -> le serveur fait seul la suite puis la verification ; app active -> il attend", () => {
  const base = routeurBase();
  let nBrave = 0;
  const w = monde((url, p, o) => {
    if (url.indexOf("search.brave.com") >= 0) { nBrave++; return [200, {web: {results: [{title: "Jean droit brut Kiabi", url: "https://www.kiabi.com/jean-1.html", description: "Jean droit. 19,99 €"}]}, results: []}]; }
    if (url.indexOf("engine=google_lens") >= 0) return [200, {visual_matches: [1, 2, 3, 4, 5].map(i => (
      {title: "Jean droit brut " + i, link: "https://www.boutique" + i + ".fr/jean-" + i, source: "Boutique " + i, thumbnail: "https://img/" + i + ".jpg", price: {extracted_value: 30 + i, currency: "EUR"}}))}];
    if (/boutique\d\.fr/.test(url)) return [200, '<script type="application/ld+json">{"@type":"Product","name":"Jean","offers":{"price":"25","priceCurrency":"EUR"}}</script>'];
    return base(url, p, o);
  });
  w.props.BRAVE_API_KEY = "b"; w.props.SERPAPI_KEY_2 = w.props.SERPAPI_KEY;
  const photo = {data: "eA==", type: "image/jpeg"};
  const r1 = w.ctx.handle({key: "k", fn: "trouver", args: [Object.assign({}, PRODUIT, {image: ""}), photo, null, true], compte: 2}).result;
  assert.strictEqual(r1.suite, true, "r1.suite " + JSON.stringify(r1).slice(0, 300));
  const file = JSON.parse(w.props.FOND || "{}");
  assert.ok(file[r1.id], "en file");
  assert.strictEqual(file[r1.id].compte, "_2", "compte SerpApi de la personne garde");
  // l'app est active sur la recherche : l'arriere-plan n'y touche pas
  w.cache["actif_" + r1.id] = String(Date.now());
  w.ctx.fondSosie();
  assert.strictEqual(nBrave, 0);
  assert.ok(JSON.parse(w.props.FOND)[r1.id], "reste en file");
  // app quittee depuis longtemps : le serveur termine tout
  w.cache["actif_" + r1.id] = String(Date.now() - 600000);
  w.ctx.fondSosie();
  assert.ok(nBrave > 0, "suite faite");
  const rec = w.ctx.handle({key: "k", fn: "recherche", args: [r1.id]}).result;
  assert.ok(!rec.suite, "suite finie");
  assert.strictEqual(rec.verifie, true, "prix verifies " + JSON.stringify(rec.resultats.map(c => [c.url, c.lienVerifie, c.prix])));
  assert.ok(rec.resultats.some(c => c.prix === 25 && c.prixVerifie), "prix lu en arriere-plan");
  assert.ok(!JSON.parse(w.props.FOND)[r1.id], "sorti de la file");
  // l'app revient ensuite et demande la suite : elle recoit la recherche finie, sans erreur
  const r2 = w.ctx.handle({key: "k", fn: "suite", args: [r1.id, photo]});
  assert.ok(r2.result && !r2.result.suite, JSON.stringify(r2).slice(0, 200));
});

test("photos comparees : autre couleur -> 4 au plus, autre type -> ecarte", () => {
  const w = monde((url, p) => {
    if (/vignette/.test(url)) return [200, {image: "image/jpeg"}];
    if (url.indexOf("generativelanguage") >= 0) return gem(JSON.stringify({notes: [
      {i: 0, similarite: 7, couleurProche: false, memeType: true}, {i: 1, similarite: 8, couleurProche: true, memeType: true},
      {i: 2, similarite: 2, couleurProche: true, memeType: false}]}));
    return [404, ""];
  });
  w.ctx.PHOTO_REF_ = {data: "eA==", type: "image/jpeg"};
  const res = [
    {titre: "Pull torsade homme (marron)", url: "https://laredoute.fr/1", image: "https://x.fr/vignette1.jpg", garder: true, similarite: 6},
    {titre: "Pull cricket blanc", url: "https://y.fr/2", image: "https://x.fr/vignette2.jpg", garder: true, similarite: 5},
    {titre: "Pantalon", url: "https://z.fr/3", image: "https://x.fr/vignette3.jpg", garder: true, similarite: 4},
    {titre: "Sans photo", url: "https://z.fr/4", image: "", garder: true, similarite: 6}];
  w.ctx.comparerPhotos_(res);
  assert.strictEqual(res.map(r => r.similarite).join(), "4,8,2,6");
  assert.strictEqual(res[2].garder, false);
});

test("temps de reponse : classement et comparaison des photos envoyes en meme temps", () => {
  const base = routeurBase();
  const w = monde((url, p, o) => {
    if (url.indexOf("engine=google_lens") >= 0) return [200, {visual_matches: [
      {title: "Pull cricket blanc", link: "https://www.careofcarl.fr/fp", source: "Care of Carl", thumbnail: "https://x.fr/vignette1.jpg"}]}];
    if (/vignette/.test(url)) return [200, {image: "image/jpeg"}];
    if (url.indexOf("generativelanguage") >= 0 && /couleurProche/.test(JSON.stringify(p))) return gem(JSON.stringify({notes: [{i: 0, similarite: 3, couleurProche: false, memeType: true, memeModele: false}]}));
    return base(url, p, o);
  });
  const photo = {data: "eA==", type: "image/jpeg"};
  w.ctx.CLASSEMENT_LOT = 1; // classement coupe en morceaux d'un candidat
  const rec = w.ctx.handle({key: "k", fn: "trouver", args: [Object.assign({}, PRODUIT, {image: ""}), photo]}).result;
  assert.ok(!rec.error, JSON.stringify(rec).slice(0, 200));
  const lotIA = w.lots.find(l => l.filter(u => /generativelanguage/.test(u)).length === rec.resultats.length + 1);
  assert.ok(lotIA, "classement (1 appel par candidat) + photos dans le meme lot");
  assert.ok(rec.resultats.filter(r => r.similarite != null && !r.nonNote).length === rec.resultats.length, "tous notes");
  const fp = rec.resultats.find(r => /careofcarl/.test(r.url));
  assert.ok(fp && fp.similarite <= 3, "note visuelle appliquee : " + (fp && fp.similarite));
});

test("prix en dollars (page vue depuis les Etats-Unis) : relue en euros, sinon le prix en euros connu reste", () => {
  const ld = (prix, dev) => '<script type="application/ld+json">{"@type":"Product","name":"Polo","offers":{"price":"' + prix + '","priceCurrency":"' + dev + '"}}</script>';
  const w = monde((url, p, o) => {
    if (/izac\.fr\/products\/polo\?currency=EUR/.test(url)) return [200, ld(95, "EUR")];
    if (/izac\.fr/.test(url)) return [200, ld(115, "USD")];
    if (/autre\.com\/p\/1\?currency=EUR/.test(url)) return [200, ld(60, "USD")];
    if (/autre\.com/.test(url)) return [200, ld(60, "USD")];
    return [404, ""];
  });
  const c = [{url: "https://izac.fr/products/polo", origine: "lens", titre: "Polo", prix: 0},
    {url: "https://autre.com/p/1", origine: "lens", titre: "Polo 2", prix: 49, devise: "EUR"}];
  w.ctx.verifierPages_(c, () => true, 2);
  assert.strictEqual(c[0].prix + " " + c[0].devise, "95 EUR");
  assert.strictEqual(c[1].prix + " " + c[1].devise, "49 EUR");
});

test("vignette : original confirme par forte ressemblance, annonce de la marque reprise", () => {
  const {ctx} = monde(routeurBase());
  const res = [
    {titre: "Polo manches longues col boutonne marine", marque: "Izac", url: "https://izac.fr/products/polo", original: true, garder: true, similarite: 10},
    {titre: "Polo IZAC Bleu", marque: "Izac", url: "https://fr.vestiairecollective.com/p-1.shtml", garder: false, horsSujet: "marque", similarite: 7},
    {titre: "Polo rouge", marque: "X", url: "https://x.fr/p/1", original: true, garder: true, similarite: 10}];
  const memes = ctx.appliquerVisuel_(res, {vus: [0, 1, 2]}, {notes: [
    {i: 0, similarite: 7, couleurProche: true, memeType: true, memeModele: false},
    {i: 1, similarite: 9, couleurProche: true, memeType: true, memeModele: false},
    {i: 2, similarite: 9, couleurProche: false, memeType: true, memeModele: false}]});
  assert.strictEqual([0, 1, 2].map(i => memes[i] ? 1 : 0).join(""), "110");
  assert.strictEqual(res[1].garder, true);
});

test("hors d'Europe ecarte (sauf photo exacte), autres devises converties en euros approximatifs", () => {
  const {ctx} = monde(routeurBase());
  assert.strictEqual(ctx.horsEurope_({url: "https://www.calvinklein.com.hk/polo-1"}), true);
  assert.strictEqual(ctx.horsEurope_({url: "https://www.calvinklein.com.hk/polo-1", exact: true}), false);
  assert.strictEqual(ctx.horsEurope_({url: "https://www.calvinklein.fr/polo-1"}), false);
  const c = ctx.cand_({titre: "Polo", url: "https://x.co.uk/p/1", prix: 100, devise: "GBP", origine: "lens"});
  assert.strictEqual(c.prix + " " + c.devise + " " + c.prixVerifie, "117 EUR false");
  assert.strictEqual(ctx.cand_({titre: "Polo", url: "https://x.fr/p/1", prix: 50, devise: "XYZ", origine: "lens"}).prix, 0);
});

test("arriere-plan : lecture + recherche en un envoi, etat de la tache relu par jeton", () => {
  const w = monde(routeurBase());
  const photo = {data: "eA==", type: "image/jpeg"};
  const entree = {url: "", texte: "jean droit brut", photo: photo};
  const rec = w.ctx.handle({key: "k", fn: "analyserTrouver", args: [entree, null, null, {jeton: "j1", photoDeEntree: true, rayon: "femme", budget: 70}]}).result;
  assert.ok(rec && rec.id, JSON.stringify(rec).slice(0, 200));
  assert.strictEqual(rec.produit.budget, 70);
  const j = w.ctx.handle({key: "k", fn: "job", args: ["j1"]}).result;
  assert.strictEqual(j.id, rec.id);
  assert.strictEqual(w.ctx.handle({key: "k", fn: "job", args: ["inconnu"]}).result, null);
});

test("affiner : l'exigence va a la lecture, au classement et a la comparaison des photos", () => {
  const w = monde(routeurBase());
  const photo = {data: "eA==", type: "image/jpeg"};
  const rec = w.ctx.handle({key: "k", fn: "analyserTrouver", args: [{url: "", texte: "baskets noires", photo: photo}, null, null,
    {jeton: "j2", photoDeEntree: true, precision: "montantes"}]}).result;
  assert.ok(rec && !rec.error, JSON.stringify(rec).slice(0, 200));
  assert.strictEqual(rec.produit.precision, "montantes");
  const ia = w.appels.filter(a => /generativelanguage/.test(a.url)).map(a => JSON.stringify(a.payload));
  assert.ok(ia.some(t => /EXIGENCE DE L'UTILISATEUR.*montantes/.test(t) && /requete2/.test(t)), "lecture");
  assert.ok(ia.some(t => /Candidats/.test(t) && /EXIGENCE DE L'UTILISATEUR : montantes/.test(t)), "classement");
});

test("original sans photo exacte : confirme seulement si la photo est la meme", () => {
  let question = "";
  const w = monde((url, p) => {
    if (/ebayimg/.test(url)) return [200, {image: "image/jpeg"}];
    if (url.indexOf("generativelanguage") >= 0) { question = JSON.stringify(p); return gem(JSON.stringify({memes: [{i: 0, meme: false}, {i: 1, meme: true}]})); }
    return [404, ""];
  });
  w.ctx.PHOTO_REF_ = {data: "eA==", type: "image/jpeg"};
  const res = [
    {titre: "Tricot/pull GOLF WANG IvoryxRed", marque: "Golf Wang", url: "https://www.ebay.fr/itm/1", image: "https://i.ebayimg.com/1.jpg", original: true, garder: true, similarite: 10, marqueCible: true},
    {titre: "Pull Golf Wang creme", marque: "Golf Wang", url: "https://www.ebay.fr/itm/2", image: "https://i.ebayimg.com/2.jpg", original: true, garder: true, similarite: 10},
    {titre: "Sans photo", marque: "Golf Wang", url: "https://www.vinted.fr/items/3", image: "", original: true, garder: true, similarite: 10},
    {titre: "Photo exacte", marque: "Golf Wang", url: "https://x.fr/p/4", image: "", original: true, exact: true, garder: true, similarite: 10}];
  w.ctx.confirmerOriginaux_(res);
  assert.ok(/meme modele/.test(question), "photos comparees par l'IA");
  assert.strictEqual(res.map(r => r.original ? 1 : 0).join(""), "0101");
  assert.strictEqual(res[0].garder, false, "page de la recherche de marque non confirmee : cachee");
  assert.strictEqual(res[2].similarite, 7);
});

console.log("\n" + ok + " tests passes");
