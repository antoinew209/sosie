// Apercu local de la page avec un serveur simule (donnees fictives, aucun appel a Apps Script).
// usage : node tools/apercu.js [port]  puis ouvrir http://localhost:8765/
const fs = require("fs"), path = require("path"), http = require("http");
const RACINE = path.join(__dirname, "..");
const PORT = Number(process.argv[2]) || 8765;

const img = (c) => "data:image/svg+xml," + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="84" height="104"><rect width="84" height="104" fill="${c}"/><path d="M28 20h28l4 70H48l-6-46-6 46H24z" fill="#ffffff55"/></svg>`);
const PRODUIT = {nom: "Jean droit Lexi", marque: "Subdued", categorie: "jean", genre: "femme", couleur: "bleu brut",
  coupe: "droite taille haute", composition: "100 % coton", prix: 89.9, devise: "EUR", prixVerifie: true,
  details: ["toile rigide", "5 poches"], qualite: "Denim 100 % coton rigide, sans elasthanne.", requete: "jean droit brut taille haute",
  image: img("#34507a"), url: "https://www.subdued.com/"};
const R = (o) => Object.assign({garder: true, devise: "EUR", prixVerifie: true, enStock: true, qualiteConnue: true, lu: {statut: "non", lieux: ""}, livraison: {statut: "inconnu"}}, o);
const REC = {id: "demo1", date: "2026-12-01T21:00", produit: PRODUIT, conseil: "Pour un jean, regardez la composition (100 % coton = tient mieux dans le temps) et le grammage de la toile ; l'elasthanne au-dela de 2 % detend vite.",
  sources: ["Google Lens (14)", "Google Shopping (28)", "Recherche Gemini (9)"], notes: ["2 article(s) propose(s) par l'IA ecarte(s) : page introuvable."],
  resultats: [
    R({titre: "Jean straight taille haute ZW", marque: "Zara", marchand: "Zara", prix: 35.95, url: "https://www.zara.com/", image: img("#3b5b8c"), origine: "ia", similarite: 8, qualite: 5, composition: "98 % coton, 2 % elasthanne", raison: "Meme coupe droite et brut fonce ; toile plus fine avec un peu d'elasthanne.", economie: 53.95, economiePct: 60, lu: {statut: "oui", lieux: "Grand-Rue, Cloche d'Or"}}),
    R({titre: "Jean droit 100 % coton bio", marque: "Arket", marchand: "Arket", prix: 69, url: "https://www.arket.com/", image: img("#2c4466"), origine: "lens", similarite: 9, qualite: 8, composition: "100 % coton biologique", raison: "Quasi identique, toile rigide de meme poids, finitions plus soignees.", economie: 20.9, economiePct: 23, livraison: {statut: "oui"}}),
    R({titre: "Jean droit taille haute", marque: "Mango", marchand: "Mango", prix: 49.99, avis: "4.5/5 (120 avis)", url: "https://shop.mango.com/", image: img("#4a6a99"), origine: "shopping", similarite: 7, qualite: 6, qualiteConnue: false, composition: "", raison: "Coupe proche, lavage un peu plus clair.", economie: 39.91, economiePct: 44, lu: {statut: "oui", lieux: "Kirchberg (Auchan)"}}),
    R({titre: "501 Original pour femme", marque: "Levi's", marchand: "Levi's", prix: 99.95, url: "https://www.levi.com/", image: img("#203858"), origine: "shopping", similarite: 7, qualite: 8, composition: "100 % coton", raison: "Reference du jean droit, plus cher.", economie: -10.05, economiePct: -11, lu: {statut: "oui", lieux: "Luxembourg-Ville"}}),
    R({titre: "Jean straight brut", marque: "Levi's", marchand: "Vinted", prix: 18, url: "https://www.vinted.fr/items/1", origine: "lens", prixVerifie: false, livraison: {statut: "probable"}, similarite: 6, qualite: 4, qualiteConnue: false, raison: "Ressemblant de loin ; marque d'entree de gamme.", economie: 71.9, economiePct: 80}),
    R({titre: "Pantalon cargo", marque: "H&M", marchand: "H&M", prix: 24.99, url: "https://www2.hm.com/", origine: "shopping", garder: false, similarite: 2, qualite: 4, raison: "Autre type de pantalon."})
  ]};
const ETAT = {historique: [{id: "demo1", date: REC.date, url: PRODUIT.url, nom: PRODUIT.nom, marque: "Subdued", prix: 89.9, devise: "EUR", image: PRODUIT.image, nb: 5, moinsCher: 32}],
  reglages: {pays: "fr"},
  veille: {date: "2026-12-01T09:00", vue: false, alertes: [],
    nouveautes: [{titre: "Nouveau modele Gemini Flash", resume: "Exemple de nouveaute : modele plus rapide dans l'offre gratuite. A tester pour la lecture des fiches.", lien: "https://ai.google.dev/", date: "2026-11-20", interet: "moyen"}],
    sondes: [{quoi: "gemini-3.5-flash-lite + recherche Google", code: 429, ok: false}, {quoi: "gemini-2.5-flash-lite + recherche Google", code: 200, ok: true}, {quoi: "SerpApi", code: 200, ok: true, detail: "212 requetes restantes ce mois"}]},
  config: {gemini: true, serpapi: true, serpReste: 212, modeleRecherche: "gemini-2.5-flash-lite", recherchesJour: 1}};

const mock = `function appel(fn, args) {
  var D = ${JSON.stringify({REC, ETAT, PRODUIT})};
  var r = {data: D.ETAT, veilleVue: Object.assign({}, D.ETAT, {veille: Object.assign({}, D.ETAT.veille, {vue: true})}),
    analyser: Object.assign({chrono: {page: 1200, ia: 2600}}, D.PRODUIT), trouver: Object.assign({}, D.REC, {aVerifier: 2, chrono: {lensShopping: 5400, classement: 4100, magasins: 2300, drive: 900}}), suite: Object.assign({}, D.REC, {aVerifier: 2, chrono: {brave: 900, classement: 4100}}), analyserTrouver: Object.assign({}, D.REC, {suite: true, aVerifier: 2, lectureMs: 2600, chrono: {lensShopping: 5400, classement: 4100, magasins: 2300, drive: 900}}), job: {id: D.REC.id}, verifier: Object.assign({}, D.REC, {verifie: true, chrono: {lensShopping: 5400, classement: 4100, magasins: 2300, drive: 900, prix: 6200}}), chercher: {candidats: [], notes: [], sources: []}, classer: D.REC, recherche: D.REC,
    testerSources: ["Version du serveur : demo", "SerpApi, requetes restantes ce mois : 180", "Google Shopping « pull femme » : 40 article(s) lus", "Detail : {}", "Gemini gemini-3.5-flash-lite : HTTP 200"],
    detecter: {visages: [[40, 380, 160, 520]], pieces: [{nom: "veste en jean bleu", categorie: "veste", box: [100, 200, 450, 800]}, {nom: "jean droit brut", categorie: "jean", box: [450, 300, 900, 700]}, {nom: "sac cabas camel", categorie: "sac", box: [400, 650, 620, 900]}]},
    reglages: D.ETAT, supprimer: D.ETAT, veille: D.ETAT}[fn];
  if ((fn === "trouver" || fn === "analyserTrouver") && /vide/.test(JSON.stringify(args))) r = {id: "", vide: true, date: "2026-12-02T10:00", produit: D.PRODUIT, resultats: [], conseil: "", sources: ["Google Shopping (0)", "Google Shopping elargi (0)"], notes: ["Google Lens non lance : pas d'image de l'article (le site bloque la lecture de sa page). Ajoute une capture du vetement seul pour l'activer.", "Requete Shopping utilisee : « pull alpaga marron glace col rond »."], aVerifier: 0, chrono: {lensShopping: 3100, drive: 800}};
  if (fn === "verifier" && Array.isArray(args[1])) r = {id: args[0], maj: D.REC.resultats.filter(function (c) { return args[1].indexOf(c.url) >= 0; }).map(function (c) { return Object.assign({}, c, {prix: 42, prixVerifie: true, lienVerifie: true}); })};
  if (fn === "verifierFin") r = Object.assign({}, D.REC, {verifie: true, aVerifier: 0});
  (window.__appels = window.__appels || []).push(fn + (fn === "verifier" ? " " + JSON.stringify(args[1] || null) : ""));
  var d = {analyser: 900, trouver: 1500, analyserTrouver: 2400, verifier: 1500, suite: 3000}[fn] || 150;
  return new Promise(function (ok) { setTimeout(function () { ok(JSON.parse(JSON.stringify(r))); }, d); });
}
function appelReel(fn, args, delai) {`;

function page() {
  let p = fs.readFileSync(path.join(RACINE, "index.html"), "utf8").replace(/\r\n/g, "\n");
  const a = "function appel(fn, args, delai) {";
  if (p.split(a).length !== 2) throw new Error("appel() introuvable");
  p = p.replace(a, mock).replace("var KEY = lsGet('so-key');", "var KEY = 'demo';")
    .replace("if ('serviceWorker' in navigator) {", "if (false) {");
  return p;
}
http.createServer((req, res) => {
  const u = req.url.split("?")[0];
  if (u === "/" || u === "/index.html") { res.writeHead(200, {"Content-Type": "text/html; charset=utf-8"}); return res.end(page()); }
  const f = path.join(RACINE, path.normalize(u).replace(/^([\\/])+/, ""));
  if (!f.startsWith(RACINE) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end(); }
  res.writeHead(200, {"Content-Type": f.endsWith(".png") ? "image/png" : f.endsWith(".webmanifest") ? "application/manifest+json" : "text/plain"});
  fs.createReadStream(f).pipe(res);
}).listen(PORT, () => console.log("apercu sur http://localhost:" + PORT + "/"));
