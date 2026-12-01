// Banc de test du backend : execute apps-script/Code.gs dans node avec des stubs Apps Script et des
// reponses Gemini / SerpApi / pages produit simulees. Aucune cle, aucun appel reseau.
// usage : node tools/banc.js
const fs = require("fs"), path = require("path"), vm = require("vm"), assert = require("assert");
const code = fs.readFileSync(path.join(__dirname, "..", "apps-script", "Code.gs"), "utf8");

function monde(routeur) {
  const props = {API_KEY: "k", GEMINI_API_KEY: "g", SERPAPI_KEY: "s"};
  const fichiers = {};
  let nId = 0;
  const appels = [];
  const fichier = (nom, contenu) => {
    const id = "f" + (++nId);
    const f = {id, nom, contenu, corbeille: false, partage: null,
      getId: () => id, isTrashed: () => f.corbeille, setTrashed: v => { f.corbeille = v; },
      getBlob: () => ({getDataAsString: () => f.contenu}), setContent: c => { f.contenu = c; },
      setSharing: (a, p) => { f.partage = a + "/" + p; }};
    fichiers[id] = f;
    return f;
  };
  const dossier = {createFile: (a, b) => typeof a === "string" ? fichier(a, b) : fichier("blob", "(image)"),
    getFilesByName: nom => { const l = Object.values(fichiers).filter(f => f.nom === nom); return {hasNext: () => l.length > 0, next: () => l.shift()}; }};
  const rep = (code, corps) => ({getResponseCode: () => code, getContentText: () => typeof corps === "string" ? corps : JSON.stringify(corps)});
  const fetch = (url, opt) => {
    opt = opt || {};
    const payload = opt.payload ? JSON.parse(opt.payload) : null;
    appels.push({url, payload});
    const r = routeur(url, payload, opt);
    if (r === "DNS") throw new Error("Address unavailable: " + url);
    return rep(r[0], r[1]);
  };
  const ctx = {
    console, JSON, Math, Date, String, Number, Array, Object, RegExp, Error, isNaN, encodeURIComponent, parseInt,
    PropertiesService: {getScriptProperties: () => ({
      getProperty: k => props[k] == null ? null : props[k], setProperty: (k, v) => { props[k] = String(v); },
      deleteProperty: k => { delete props[k]; }})},
    UrlFetchApp: {fetch, fetchAll: reqs => reqs.map(q => fetch(q.url, q))},
    Utilities: {formatDate: (d, tz, f) => f === "yyyy-MM-dd" ? "2026-12-01" : "2026-12-01T21:00", getUuid: () => "id" + String(++nId).padStart(6, "0") + "-0000",
      sleep: () => {}, base64Decode: s => s, newBlob: () => ({})},
    DriveApp: {getFoldersByName: () => ({hasNext: () => true, next: () => dossier}), createFolder: () => dossier,
      getFileById: id => { if (!fichiers[id]) throw new Error("absent"); return fichiers[id]; }, getRootFolder: () => dossier,
      Access: {ANYONE_WITH_LINK: "ANYONE_WITH_LINK"}, Permission: {VIEW: "VIEW"}},
    MimeType: {PLAIN_TEXT: "text/plain"},
    LockService: {getScriptLock: () => ({waitLock: () => {}, releaseLock: () => {}})},
    ContentService: {createTextOutput: t => ({setMimeType: () => t}), MimeType: {JSON: "json"}},
    ScriptApp: {getProjectTriggers: () => [], deleteTrigger: () => {},
      newTrigger: () => { const b = {timeBased: () => b, onMonthDay: () => b, atHour: () => b, inTimezone: () => b, create: () => b}; return b; }},
    Logger: {log: () => {}}
  };
  vm.createContext(ctx);
  vm.runInContext(code, ctx);
  return {ctx, props, appels, fichiers};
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
        for (let i = 0; i < n; i++) res.push({i, marque: i === 0 ? "Zara" : "Asos", garder: i !== 2, similarite: 8 - i, qualite: 6, qualiteConnue: i === 0, raison: "proche"});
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
  assert.strictEqual(c.find(x => /asos/.test(x.url)).lienVerifie, false, "403 garde mais non verifie");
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

test("chercher : ni SerpApi ni recherche Gemini -> erreur qui dit pourquoi", () => {
  const w = monde(routeurBase());
  delete w.props.SERPAPI_KEY;
  const e = w.ctx.handle({key: "k", fn: "chercher", args: [PRODUIT, null]}).error;
  assert.ok(/aucun article/.test(e) && /SerpApi/.test(e), e);
});

test("chercher : quota SerpApi epuise -> aucune requete Lens/Shopping", () => {
  const base = routeurBase({g3: G3});
  const w = mondeG3((url, p) => url.indexOf("serpapi.com/account") >= 0 ? [200, {total_searches_left: 1}] : base(url, p));
  const r = w.ctx.handle({key: "k", fn: "chercher", args: [PRODUIT, null]}).result;
  assert.ok(!w.appels.some(a => /engine=/.test(a.url)));
  assert.ok(r.notes.some(n => /epuise/.test(n)));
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
  const n = () => w.appels.filter(a => a.payload && /livre-t-elle au Grand-Duche/.test(JSON.stringify(a.payload))).length;
  assert.strictEqual(n(), 1);
  w.ctx.handle({key: "k", fn: "classer", args: [PRODUIT, RECOLTE]});
  assert.strictEqual(n(), 1, "marchands deja connus : pas de nouvel appel");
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

test("limite de recherches par jour", () => {
  const w = monde(routeurBase());
  w.props.RECHERCHES_JOUR = "2026-12-01|25";
  assert.ok(/limite/.test(w.ctx.handle({key: "k", fn: "analyser", args: [{texte: "jean"}]}).error));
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

console.log("\n" + ok + " tests passes");
