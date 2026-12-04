/**
 * Sosie — backend Google Apps Script.
 * A partir d'un article (lien, photo ou description), trouve des articles similaires moins chers ou
 * de meilleur rapport qualite/prix, en signalant les enseignes qui ont un magasin au Luxembourg.
 *
 * Moteurs (choix du user 01/12/2026, revu le soir meme apres testCles) :
 *  - SerpApi gratuit (250 requetes/mois) : Google Lens (photo -> articles visuellement proches),
 *    Google Shopping, et Google Maps pour savoir si une enseigne a un magasin au Luxembourg (resultat
 *    garde 6 mois). Cle SERPAPI_KEY.
 *  - Gemini 3.x Flash (gratuit, sans recherche) : lecture de la fiche de depart et classement.
 *  - Recherche Google par Gemini : INDISPONIBLE gratuitement sur la cle du user (01/12/2026 : Gemini 3
 *    -> 429 quota 0, Gemini 2.5/2.0 -> 404 « no longer available to new users »). La veille mensuelle
 *    reteste Gemini 3 et l'active seule (propriete RECHERCHE_G3) le jour ou Google l'ouvre.
 *
 * Deploiement :
 * 1. script.google.com -> Nouveau projet -> coller ce fichier (remplace Code.gs).
 * 2. Parametres du projet -> Proprietes du script :
 *    API_KEY = une chaine secrete (cle de l'URL #k= du front)
 *    GEMINI_API_KEY = cle Google AI Studio (la meme que Coach Nutrition convient)
 *    SERPAPI_KEY = cle SerpApi (facultative)
 * 3. Choisir la fonction `installer` en haut de l'editeur -> Executer -> accepter les autorisations
 *    (cree la veille mensuelle et lance une premiere veille).
 * 4. Deployer -> Nouveau deploiement -> Application Web -> executer en tant que Moi, acces Tout le monde
 *    -> copier l'URL /exec dans EXEC de index.html.
 */

var VERSION = '2026-12-04 ia saturee';  // affichee dans l'app : confirme que le bon code est deploye
var DB_FOLDER_NAME = 'Sosie';
var DB_FILE_NAME = 'db.json';
var TZ = 'Europe/Luxembourg';
var HISTORIQUE_MAX = 40;
var RECHERCHES_MAX_JOUR = 0;           // 0 = pas de limite (demande du user 03/12) ; SerpApi garde son garde-fou mensuel
var SERP_TENUE = 1;                    // 03/12 : piece de tenue = Lens seul
var SERP_PAR_RECHERCHE = 2;            // 03/12 (choix du user) : 2 credits au plus ; 1 par piece de tenue
var SERP_RESERVE = 0;                  // requetes SerpApi a ne jamais entamer
var SEUIL_CANDIDATS = 20;              // en dessous, la recherche s'assouplit (paliers Shopping)
var ASSOUPLIR_MAX = 1;                 // 02/12 : 1 palier au plus (quota SerpApi epuise en un jour avec 3)
var EXACTS_SANS_PRIX_MAX = 6;          // pages a photo exacte sans prix gardees (presse surtout)
var CANDIDATS_MAX = 48;                // envoyes au classement (moins = reponse Gemini plus courte, donc plus rapide)
var VERIF_APRES_MAX = 24;               // 04/12 (lenteur : un lot de 12 pages a pris 2 min) : 2 lots au plus
var VERIF_LOT = 12;                     // pages ouvertes par appel de verification (temps d'Apps Script)              // apres l'affichage : pages ouvertes pour lire prix et photo
var VERIF_MAX = 16;                    // pages candidates ouvertes (en parallele) pour verifier lien et prix
var LU_CACHE_JOURS = {oui: 365, non: 180, inconnu: 14}; // un magasin ouvert ferme rarement : on economise SerpApi
var PAYS = ['fr', 'be', 'de', 'nl', 'it'];

// Gemini 3.x : gratuits, sans recherche Google. Le plus rapide d'abord, les autres en secours.
var GEMINI_MODELES = ['gemini-3.5-flash-lite', 'gemini-3.6-flash', 'gemini-3.8-flash']; // 04/12 : 3.8-flash en dernier (83 a 146 s vus en secours du classement, 3.6-flash 2 a 3 s)
var DEBUT_ = Date.now();                // debut de l'execution (globales relues a chaque appel)
var IA_REESSAI_MAX_MS = 60000;          // pas de 2e tournee de modeles apres 60 s d'execution (03/12 : lenteur)
// Recherche Google par Gemini : aucun modele gratuit sur cette cle (01/12/2026, voir en-tete). La
// veille place ici un modele Gemini 3 (propriete RECHERCHE_G3) le jour ou Google l'ouvre.
var LU_MAPS_MAX = 3;                   // enseignes inconnues verifiees sur Google Maps par recherche
var LU_LL = '@49.6116,6.1300,10z';     // carte centree sur le Grand-Duche

var UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';

// ---------------------------------------------------------------------------
// Points d'entree
// ---------------------------------------------------------------------------
function doPost(e) {
  var body = {};
  try { body = JSON.parse(e.postData.contents); } catch (err) {}
  return json_(handle(body));
}
function doGet(e) {
  return json_(handle({fn: e.parameter.fn, key: e.parameter.key, args: []}));
}
function json_(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}

// 03/12 (choix du user) : un compte SerpApi par personne. Chaque appareil dit le sien (reglages) ; le compte 2
// (sa fille) a ses propres cle et quota (SERPAPI_KEY_2, SERP_RESTE_2...). Quota vide -> Brave, JAMAIS l'autre compte.
var COMPTE_SERP_ = '';
function pS_(nom) { return nom + COMPTE_SERP_; }
function handle(body) {
  COMPTE_SERP_ = body && Number(body.compte) === 2 ? '_2' : '';
  try {
    var cle = PropertiesService.getScriptProperties().getProperty('API_KEY');
    if (!cle || body.key !== cle) return {error: 'cle invalide'};
    var fn = FUNCTIONS[body.fn];
    if (typeof fn !== 'function') return {error: 'fonction inconnue: ' + body.fn};
    var args = Array.isArray(body.args) ? body.args : body.args && typeof body.args === 'object' ? [body.args] : [];
    if (/^(suite|verifier|verifierFin)$/.test(body.fn) && args[0]) appActive_(args[0]);
    return {result: fn.apply(null, args)};
  } catch (err) {
    console.log('[sosie] ERREUR ' + body.fn + ' : ' + String(err && err.stack || err).slice(0, 500));
    return {error: String(err && err.message || err)};
  }
}
// Resume d'une recherche dans le journal du serveur (Cloud Logging, lu avec `clasp logs`) : ce que l'IA a
// compris, ce que chaque source a renvoye, et chaque article trouve, garde ou ecarte.
function journalRecherche_(rec) {
  try {
    var p = rec.produit || {};
    console.log('[sosie] RECHERCHE ' + JSON.stringify({
      version: VERSION, id: rec.id, vide: !!rec.vide,
      produit: {nom: p.nom, marque: p.marque, categorie: p.categorie, couleur: p.couleur, coupe: p.coupe, genre: p.genre,
        prix: p.prix, requete: p.requete, image: !!p.image, site: hote_(p.url), lecture: p.lecture, budget: p.budget || 0},
      sources: rec.sources, notes: rec.notes, appels: rec.diag, chrono: rec.chrono,
      articles: (rec.resultats || []).map(function (c) {
        return [c.origine, hote_(c.url), c.marque || c.marchand, c.prix || '?', c.garder ? 'garde' : 'ECARTE',
          c.original ? 'ORIGINAL' : '', c.nonNote ? 'non-note' : 's' + c.similarite, (c.titre || '').slice(0, 70),
          (c.raison || '').slice(0, 90)].join(' | ');
      })
    }));
  } catch (e) {}
}

// Chronometre par etape (ms), renvoye a l'app pour savoir ce qui est lent.
var CHRONO_ = {};
var DIAG_ = [];   // ce que chaque appel SerpApi a renvoye (pour le bouton « Copier le diagnostic »)
// Chaque etape est aussi ecrite dans le journal Apps Script (menu Executions) : si une recherche
// n'aboutit pas, la derniere ligne dit ou elle s'est arretee.
function chrono_(nom, t0) {
  var ms = Date.now() - t0;
  CHRONO_[nom] = (CHRONO_[nom] || 0) + ms;
  console.log("[sosie] " + nom + " : " + ms + " ms");
}

var FUNCTIONS = {
  data: function () { return etat_(); },
  analyser: function (entree) { return analyser_(entree || {}); },
  chercher: function (produit, photo) { return chercher_(produit || {}, photo || null); },
  classer: function (produit, recolte) { return classer_(produit || {}, recolte || {}); },
  // recolte + classement en un seul appel (une seule lecture et une seule ecriture Drive)
  trouver: function (produit, photo, entiere, rapide) {
    CHRONO_ = {};
    DIAG_ = [];
    PHOTO_REF_ = photo || null;
    produit = produit || {};
    PRECISION_ = String(produit.precision || '');
    delete produit.chrono;
    var t = Date.now(), db = loadDb();
    chrono_('drive', t);
    // 04/12 : en deux temps (pas pour une piece de tenue) : premiers resultats tout de suite, « suite » ensuite
    // 04/12 : aussi avec la photo entiere (photo d'une seule piece : l'app l'envoie pour la recherche par image)
    if (rapide) {
      var p0 = JSON.stringify(produit);
      var r1 = chercher_(produit, photo || null, db, entiere || null, {phase: 1});
      if (r1.etat) {
        var id1 = Utilities.getUuid().slice(0, 8), garde = false;
        try {
          CacheService.getScriptCache().put('suite_' + id1, JSON.stringify({etat: r1.etat, produit: p0}), 3600);
          garde = true;
        } catch (e) { DIAG_.push({suite: 'non gardee : ' + String(e.message || e).slice(0, 80)}); }
        return planifierFond_(classer_(produit, r1, db, {id: id1, suite: garde}));
      }
      return planifierFond_(classer_(produit, r1, db));
    }
    return planifierFond_(classer_(produit, chercher_(produit, photo || null, db, entiere || null), db));
  },
  // 04/12 : 2e phase d'une recherche en deux temps (marque, Brave, assouplissement) ; remplace la 1re dans l'historique
  suite: function (id, photo) {
    CHRONO_ = {};
    DIAG_ = [];
    var cache = CacheService.getScriptCache(), v = cache.get('suite_' + String(id || ''));
    // 04/12 : la suite peut etre faite par l'app OU en arriere-plan (fondSosie) : la 1re qui arrive la prend
    if (!v || !prendreSuite_(id)) {
      var deja = loadDb().recherches.filter(function (x) { return x.id === id; })[0];
      if (deja) return deja; // faite (ou en cours) ailleurs : l'app relit jusqu'a la fin
      throw new Error('suite introuvable (plus d\'une heure ?)');
    }
    var s0 = JSON.parse(v), produit = JSON.parse(s0.produit);
    PHOTO_REF_ = photo || null;
    PRECISION_ = String(produit.precision || '');
    var t = Date.now(), db = loadDb();
    chrono_('drive', t);
    var rec = classer_(produit, chercher_(produit, null, db, null, {phase: 2, etat: JSON.parse(s0.etat)}), db, {id: id});
    cache.remove('suite_' + id);
    return rec;
  },
  // 03/12 (demande du user : chercher meme app en arriere-plan) : lecture + recherche en UN envoi. iPhone met
  // l'app en pause en arriere-plan, mais une fois l'envoi parti le serveur va au bout. Etat de la tache dans le
  // cache (jeton de l'app) : l'app le relit a son retour (« job »).
  analyserTrouver: function (entree, photo, entiere, o) {
    o = o || {};
    entree = entree || {};
    var jeton = String(o.jeton || '').slice(0, 40), cache = CacheService.getScriptCache();
    var note = function (v) { if (jeton) { try { cache.put('job_' + jeton, JSON.stringify(v), 3600); } catch (e) {} } };
    note({etat: 'en cours'});
    // la photo n'est envoyee qu'une fois (deja dans l'entree)
    if (!photo && o.photoDeEntree) photo = entree.photo || null;
    if (!entiere && o.entiereDeContexte) entiere = entree.contexte || null;
    try {
      if (o.precision) entree.precision = String(o.precision).slice(0, 200);
      var t = Date.now(), p = analyser_(entree);
      var lecture = Date.now() - t;
      if (entree.precision) p.precision = entree.precision;
      if (o.rayon && ['femme', 'homme'].indexOf(p.genre) < 0) p.genre = o.rayon;
      if (Number(o.budget) > 0) p.budget = Number(o.budget);
      var rec = FUNCTIONS.trouver(p, photo, entiere, !!o.rapide);
      rec.lectureMs = lecture;
      note(rec.id ? {id: rec.id} : {rec: rec});
      return rec;
    } catch (e) {
      note({erreur: String(e.message || e)});
      throw e;
    }
  },
  job: function (jeton) {
    var v = CacheService.getScriptCache().get('job_' + String(jeton || '').slice(0, 40));
    return v ? JSON.parse(v) : null;
  },
  // verification des prix sur les pages marchandes, lancee par l'app APRES l'affichage des resultats
  // 04/12 : l'app envoie la verification par petits morceaux en parallele (urls), puis « verifierFin »
  verifier: function (id, urls) { return Array.isArray(urls) ? verifierMorceau_(id, urls) : verifierRecherche_(id); },
  verifierFin: function (id) { return verifierFin_(id); },
  recherche: function (id) {
    var r = loadDb().recherches.filter(function (x) { return x.id === id; })[0];
    if (!r) throw new Error('recherche introuvable');
    return r;
  },
  supprimer: function (id) {
    avecDb_(function (db) { db.recherches = db.recherches.filter(function (x) { return x.id !== id; }); });
    return etat_();
  },
  reglages: function (r) {
    avecDb_(function (db) {
      r = r || {};
      if (PAYS.indexOf(r.pays) >= 0) db.reglages.pays = r.pays;
    });
    return etat_();
  },
  veille: function () { veille_(); return etat_(); },
  testerSources: function () { return testerSources_(); },
  veilleVue: function () { avecDb_(function (db) { if (db.veille) db.veille.vue = true; }); return etat_(); },
  // mode tenue : les pieces d'une photo (vetements, chaussures, sacs, accessoires) avec leur cadre
  detecter: function (photo) { return detecter_(photo); }
};

// Bouton « Tester les sources » : un vrai appel Google Shopping (1 credit) et Gemini, resultat brut.
function testerSources_() {
  DIAG_ = [];
  var sp = PropertiesService.getScriptProperties(), cle = sp.getProperty(pS_('SERPAPI_KEY')), g = sp.getProperty('GEMINI_API_KEY');
  var l = ['Version du serveur : ' + VERSION];
  if (!cle) l.push('SerpApi (compte ' + (COMPTE_SERP_ ? '2' : '1') + ') : pas de cle ' + pS_('SERPAPI_KEY') + ' dans les proprietes du script');
  else {
    l.push('SerpApi (compte ' + (COMPTE_SERP_ ? '2' : '1') + '), requetes restantes ce mois : ' + majQuotaSerp_(cle));
    var r = serpLot_(cle, [{engine: 'google_shopping', q: 'pull femme', gl: 'fr', hl: 'fr', safe: 'active'}])[0];
    consommeSerp_(1);
    l.push('Google Shopping « pull femme » : ' + (r.erreur ? 'ERREUR ' + r.erreur : lireShopping_(r.o).length + ' article(s) lus'));
    l.push('Detail : ' + JSON.stringify(DIAG_[0] || {}));
  }
  var v = visionDispo_();
  if (!v.cle) l.push('Vision : pas de cle VISION_API_KEY');
  else {
    // l'image est telechargee ici puis envoyee en octets (Vision ne lit pas toutes les URL)
    var rv;
    try {
      var img = UrlFetchApp.fetch('https://www.google.com/images/branding/googlelogo/2x/googlelogo_color_272x92dp.png', {muteHttpExceptions: true});
      rv = img.getResponseCode() === 200 ? visionWeb_(v.cle, {data: Utilities.base64Encode(img.getContent())}) : {erreur: 'image test illisible (HTTP ' + img.getResponseCode() + ')'};
    } catch (eImg) { rv = {erreur: 'image test : ' + eImg.message}; }
    l.push('Vision (image test) : ' + (rv.erreur ? 'ERREUR ' + rv.erreur : rv.pages.length + ' page(s), indices : ' + rv.indices.slice(0, 3).join(', ')) +
      ' ; ' + (v.reste - 1) + ' analyse(s) restante(s) ce mois sur ' + VISION_MOIS_MAX);
  }
  var b = braveDispo_();
  if (!b.cle) l.push('Brave : pas de cle BRAVE_API_KEY');
  else {
    var rb = braveLot_(b.cle, ['pull femme'], 'fr')[0];
    l.push('Brave « pull femme » : ' + (rb.erreur ? 'ERREUR ' + rb.erreur : lireBrave_(rb.o).length + ' page(s) lues') + ' ; ' +
      (b.reste - 1) + ' requete(s) restante(s) ce mois sur ' + BRAVE_MOIS_MAX);
  }
  if (!g) l.push('Gemini : pas de cle GEMINI_API_KEY');
  else {
    var q = requeteGemini_(g, GEMINI_MODELES[0], {entree: 'Dis bonjour.', max: 100});
    l.push('Gemini ' + GEMINI_MODELES[0] + ' : HTTP ' + q.code + (q.msg ? ' (' + q.msg + ')' : ''));
  }
  return l;
}

function etat_() {
  var db = loadDb(), sp = PropertiesService.getScriptProperties();
  return {
    historique: db.recherches.map(function (r) {
      var best = (r.resultats || []).filter(function (x) { return x.garder && x.prix > 0; })
        .sort(function (a, b) { return a.prix - b.prix; })[0];
      return {id: r.id, date: r.date, url: r.produit.url || '', nom: r.produit.nom, marque: r.produit.marque, prix: r.produit.prix,
        devise: r.produit.devise, image: r.produit.image, nb: (r.resultats || []).filter(function (x) { return x.garder; }).length,
        moinsCher: best ? best.prix : 0};
    }),
    reglages: db.reglages,
    veille: db.veille || null,
    config: {
      gemini: !!sp.getProperty('GEMINI_API_KEY'),
      serpapi: !!sp.getProperty(pS_('SERPAPI_KEY')),
      brave: !!sp.getProperty('BRAVE_API_KEY'),
      vision: !!sp.getProperty('VISION_API_KEY'),
      serpReste: Number(sp.getProperty(pS_('SERP_RESTE')) || -1),
      compteSerp: COMPTE_SERP_ ? 2 : 1,
      modeleRecherche: modelesRecherche_()[0],
      recherchesJour: compteJour_(false),
      version: VERSION
    }
  };
}

// ---------------------------------------------------------------------------
// 1. Analyse de l'article de depart
// ---------------------------------------------------------------------------
var SCHEMA_PRODUIT = {
  type: 'object',
  properties: {
    nom: {type: 'string', description: 'Nom court de l\'article, en francais'},
    marque: {type: 'string', description: 'Marque SEULEMENT si elle est ecrite (fiche produit, logo ou etiquette lisible sur la photo) ; jamais devinee d\'apres le style ou la ressemblance ; vide sinon'},
    categorie: {type: 'string', description: 'Type de vetement ou accessoire, ex. jean, pull, baskets'},
    genre: {type: 'string', enum: ['femme', 'homme', 'mixte', 'enfant', 'inconnu']},
    couleur: {type: 'string'},
    coupe: {type: 'string', description: 'Coupe ou forme, ex. droite taille haute, oversize'},
    composition: {type: 'string', description: 'Matieres avec pourcentages si connues, vide sinon'},
    prix: {type: 'number', description: 'Prix de vente actuel, 0 si inconnu'},
    devise: {type: 'string', description: 'Code ISO, ex. EUR'},
    details: {type: 'array', items: {type: 'string'}, description: '3 a 6 details distinctifs (style, finitions, matiere)'},
    qualite: {type: 'string', description: 'Une phrase : ce qui fait la qualite de cet article (matiere, grammage, fabrication)'},
    requete: {type: 'string', description: 'Requete Google Shopping en francais, 3 a 7 mots, SANS la marque : le type exact + ce qui le rend reconnaissable (forme, motif, matiere, detail : « chapeau paille tresse franges », pas « chapeau marron ») + la couleur'},
    requete2: {type: 'string', description: 'Seconde requete Shopping, 3 a 6 mots, SANS la marque, avec d\'autres mots que la premiere (synonyme du type, autre detail distinctif, nom du style : « sac bowling cuir bicolore »), pour trouver d\'autres dupes'}
  },
  required: ['nom', 'marque', 'categorie', 'genre', 'couleur', 'coupe', 'composition', 'prix', 'devise', 'details', 'qualite', 'requete', 'requete2']
};
var SYS_ANALYSE = 'Tu es un acheteur mode expert. On te donne un vetement ou accessoire (fiche produit, photo ou ' +
  'description). Decris-le pour pouvoir lui trouver des equivalents dans d\'autres marques : type exact, coupe, couleur, ' +
  'matiere, details qui comptent pour le style et pour la qualite. N\'invente ni prix ni composition : laisse 0 ou vide ' +
  'si l\'information n\'est pas donnee. Si l\'adresse de la page indique un nom de modele ou une couleur, ils sont fiables : ' +
  'garde exactement cette couleur. Sur une photo, ne mentionne un detail (sans manches, manches courtes, longueur, col) ' +
  'que s\'il est clairement visible : un bord de photo qui coupe le vetement ne veut pas dire que la partie manque. ' +
  'Dans le doute, ne precise pas ce detail. Reponds en francais.';
// Photos : modele plus fiable en vision d'abord (Flash-Lite a decrit « sans manches » un pull a manches, 02/12)
// 03/12 : 3.8 Flash en tete rendait l'analyse photo trop longue (> 2 min, saturation) -> modele rapide d'abord,
// avec une reflexion « low » au lieu de « minimal » ; les modeles lourds seulement en secours.
// 02/12 : 3.1-flash-lite retire partout (40 a 78 s par appel sous surcharge : recherche de 251 s)
var GEMINI_VISION = ['gemini-3.5-flash-lite', 'gemini-3.6-flash', 'gemini-3.8-flash'];

function analyser_(e) {
  CHRONO_ = {};
  var texte = String(e.texte || '').trim().slice(0, 800);
  var url = urlPropre_(e.url) || urlPropre_((texte.match(/https?:\/\/\S+/) || [''])[0]);
  if (url && !e.url) texte = texte.replace(/https?:\/\/\S+/, '').trim();
  var photo = photoPropre_(e.photo), contexte = photo ? photoPropre_(e.contexte) : null;
  var images = [photo, contexte].filter(Boolean), modelesIa = photo ? GEMINI_VISION : GEMINI_MODELES;
  if (!url && !texte && !photo) throw new Error('colle un lien, ajoute une photo ou decris l\'article');
  compteJour_(true);

  var infos = {}, lu = false, lecture = null, page = null;
  if (url) {
    var tp = Date.now();
    page = lirePage_(url);
    chrono_('page', tp);
    if (page.ok) {
      infos = infosPage_(page.html);
      // une page de controle anti-robots repond 200 mais sans fiche produit : on ne la considere pas lue
      lu = !!(infos.nom || infos.prix || infos.image) || infos.texte.length > 3000;
    }
    lecture = {http: page.code, octets: page.html.length, fiche: !!(infos.nom || infos.prix), image: !!infos.image, essais: page.essais};
  }
  var consigne = [];
  // 03/12 : « Affiner » (« montantes » pour des baskets) : exigence a reporter dans le nom, la coupe et les requetes
  var exigence = String(e.precision || '').trim().slice(0, 200);
  if (exigence) consigne.push('EXIGENCE DE L\'UTILISATEUR (a respecter absolument : l\'inclure dans le nom, la coupe ou les ' +
    'details, et dans requete et requete2) : « ' + exigence + ' »');
  if (url) consigne.push('Lien de la fiche produit : ' + url);
  var indices = indicesUrl_(url);
  if (indices.length) consigne.push('Mots de l\'adresse de la page (fiables : nom du modele, couleur exacte) : ' +
    indices.map(function (m) { return '« ' + m + ' »'; }).join(', ') + '.');
  if (infos.nom) consigne.push('Donnees structurees de la page : ' + JSON.stringify({nom: infos.nom, marque: infos.marque,
    prix: infos.prix, devise: infos.devise, matiere: infos.matiere, description: infos.description}));
  if (lu) consigne.push('Texte de la page (extrait) :\n' + infos.texte.slice(0, 9000));
  if (photo && texte) {
    // photo + nom (mode tenue : piece decoupee) : seul l'article nomme compte, meme si la decoupe montre
    // aussi d'autres vetements (02/12 : « chemise rose a motifs » decrite comme le pull porte dessus)
    if (contexte) consigne.push('Deux images : la 1re est la piece decoupee, la 2e la photo entiere (pour voir la piece en ' +
      'entier, ses manches et sa longueur).');
    consigne.push('ARTICLE A DECRIRE (priorite absolue) : « ' + texte + ' ». Une photo est jointe : ne decris QUE cet ' +
      'article, meme si d\'autres vetements ou accessoires sont visibles. Le type (categorie) doit etre celui de ce nom.');
  } else {
    if (texte) consigne.push('Precisions de l\'utilisateur : ' + texte);
    if (photo) consigne.push('Une photo de l\'article est jointe.');
  }

  var r, p, ti = Date.now(), methode = 'gemini';
  // 04/12 (Zalando Prive : une echarpe cherchee comme « vetement mode q00 ») : page illisible, ni photo ni texte, et
  // une adresse faite de codes -> on ne devine pas l'article, on demande une capture
  var motsUtiles = indices.filter(function (m) { return !/\d/.test(m); });
  var sansIndice = url && !lu && !texte && !photo && !motsUtiles.length;
  var refus = 'je n\'arrive pas a lire cette page (' + hote_(url) + ' la ferme aux robots) et son adresse ne dit pas ce ' +
    'qu\'est l\'article. Fais une capture d\'ecran de l\'article et utilise « Rechercher a partir d\'une image », ou decris-le.';
  if (sansIndice && page && page.lent) throw new Error(refus); // site qui ne repond pas : Gemini y resterait bloque 3 min
  if (url && !lu) {
    // page fermee aux robots : Gemini la lit avec son outil de lecture d'URL (gratuit)
    try {
      r = appelIA_({modeles: modelesIa, reflexion: photo ? 'low' : '', systeme: SYS_ANALYSE, images: images, outils: [{type: 'url_context'}],
        texte: consigne.join('\n\n') + '\n\nLis la page du lien puis reponds UNIQUEMENT avec un objet JSON de la forme ' +
          JSON.stringify(Object.assign(exempleSchema_(SCHEMA_PRODUIT), {image: 'URL complete de la photo principale du produit si la page la donne, sinon vide'})) + '.'});
      p = jsonLibre_(r.texte);
      if (p) methode = 'gemini-url';
    } catch (err) { p = null; }
    // sans page ni texte ni photo, les mots de l'adresse suffisent souvent (« pull joseph marron glace »)
    if (!p && sansIndice) throw new Error(refus);
  }
  if (!p) {
    r = appelIA_({modeles: modelesIa, reflexion: photo ? 'low' : '', systeme: SYS_ANALYSE, images: images, schema: SCHEMA_PRODUIT, texte: consigne.join('\n\n')});
    p = r.json;
  }
  chrono_('ia', ti);
  var o = produitPropre_(p, infos, url);
  if (photo && !lu) verifierManches_(o, images);
  o.chrono = CHRONO_;
  if (lecture) { lecture.methode = lu ? 'page' : methode; o.lecture = lecture; }
  console.log('[sosie] ANALYSE ' + JSON.stringify({texte: texte, site: hote_(url), photo: !!photo, contexte: !!contexte,
    modele: r && r.modele, nom: o.nom, categorie: o.categorie, couleur: o.couleur, coupe: o.coupe, requete: o.requete, requete2: o.requete2,
    image: !!o.image, details: o.details}));
  return o;
}

// 03/12 : Flash-Lite voit « sans manches » un pull blanc a manches porte par un mannequin noir (bras
// et manches confondus). Une affirmation « sans manches » sur photo est donc reverifiee par une question
// ciblee a un modele plus fort ; s'il voit des manches (ou ne repond pas), la mention est retiree.
var RE_SANS_MANCHES = /\s*\b(sans manches?|sleeveless|d[eé]bardeur)\b/gi;
var SCHEMA_MANCHES = {type: 'object', properties: {
  manches: {type: 'string', enum: ['longues', 'courtes', 'aucune', 'incertain'], description: 'Manches du vetement decrit'}},
  required: ['manches']};
function verifierManches_(o, images) {
  var texte = [o.nom, o.requete].concat(o.details || []).join(' ');
  if (!new RegExp(RE_SANS_MANCHES.source, 'i').test(texte)) return;
  var t = Date.now(), manches = 'incertain';
  try {
    var r = appelIA_({modeles: ['gemini-3.6-flash', 'gemini-3.8-flash', 'gemini-3.5-flash-lite'], images: images, schema: SCHEMA_MANCHES,
      max: 300, systeme: 'Tu regardes une photo de mode avec attention.',
      texte: 'Le vetement « ' + o.nom + ' » (' + (o.couleur || '') + ') sur la photo : a-t-il des manches ? Regarde les bras : ' +
        'un tissu de la couleur du vetement qui couvre le bras = des manches, meme si la peau de la personne est foncee ' +
        'ou claire. « aucune » seulement si les epaules et les bras sont nus ou couverts par un AUTRE vetement.'});
    manches = (r.json || {}).manches || 'incertain';
  } catch (e) {}
  chrono_('manches', t);
  console.log('[sosie] MANCHES ' + manches + ' pour « ' + o.nom + ' »');
  if (manches === 'aucune') return;
  var net = function (v) { return String(v || '').replace(RE_SANS_MANCHES, '').replace(/\s+/g, ' ').trim(); };
  o.nom = net(o.nom) || o.categorie || 'Article';
  o.requete = net(o.requete) || [o.categorie, o.couleur].filter(Boolean).join(' ');
  o.requete2 = net(o.requete2);
  o.details = (o.details || []).map(net).filter(String);
}
function imageIa_(u) {
  u = urlPropre_(u);
  return u && !/\s/.test(u) && !/\.(html?|php)(\?|$)/i.test(u) ? u : '';
}
function produitPropre_(p, infos, url) {
  p = p || {};
  var s = function (v, n) { return String(v == null ? '' : v).trim().slice(0, n || 200); };
  var o = {
    nom: s(infos.nom || p.nom, 140) || 'Article',
    marque: s(infos.marque || p.marque, 60),
    categorie: s(p.categorie, 60),
    genre: ['femme', 'homme', 'mixte', 'enfant'].indexOf(p.genre) >= 0 ? p.genre : '',
    couleur: s(p.couleur, 60),
    coupe: s(p.coupe, 100),
    composition: s(p.composition || infos.matiere, 200),
    prix: Number(infos.prix) > 0 ? Number(infos.prix) : Number(p.prix) > 0 ? Math.round(Number(p.prix) * 100) / 100 : 0,
    devise: s(infos.devise || p.devise || 'EUR', 3).toUpperCase(),
    prixVerifie: Number(infos.prix) > 0,
    details: (Array.isArray(p.details) ? p.details : []).map(function (d) { return s(d, 120); }).filter(String).slice(0, 6),
    qualite: s(p.qualite, 240),
    // requete de secours si Gemini n'en donne pas (page lue par url_context) : type + couleur, sinon le nom
    requete: s(p.requete, 80) || s([p.categorie, p.couleur].filter(Boolean).join(' '), 80) || s(infos.nom || p.nom, 80),
    requete2: s(p.requete2, 80),
    image: infos.image || imageIa_(p.image),
    url: url || ''
  };
  if (o.marque && o.requete.toLowerCase().indexOf(o.marque.toLowerCase()) >= 0) {
    o.requete = o.requete.replace(new RegExp(echappeRe_(o.marque), 'ig'), '').replace(/\s+/g, ' ').trim();
  }
  if (o.marque) o.requete2 = o.requete2.replace(new RegExp(echappeRe_(o.marque), 'ig'), '').replace(/\s+/g, ' ').trim();
  if (norm_(o.requete2) === norm_(o.requete)) o.requete2 = '';
  return o;
}

// ---------------------------------------------------------------------------
// Mode tenue (02/12) : Gemini repere chaque piece d'une photo et son cadre ; l'app decoupe la photo
// et lance une recherche par piece cochee. Gratuit (Gemini), ne compte pas dans les recherches du jour.
// ---------------------------------------------------------------------------
var PIECES_MAX = 6;
var SCHEMA_PIECES = {
  type: 'object',
  properties: {pieces: {type: 'array', items: {
    type: 'object',
    properties: {
      nom: {type: 'string', description: 'Nom court en francais : type + couleur + matiere, ex. « veste en jean bleu clair », « sac cabas en cuir camel ». Jamais de detail de manches, de longueur ou de col'},
      categorie: {type: 'string', description: 'Type : veste, manteau, pull, chemise, t-shirt, robe, jupe, pantalon, jean, short, chaussures, baskets, bottes, sac, ceinture, lunettes, bijou, chapeau, echarpe...'},
      box_2d: {type: 'array', items: {type: 'integer'}, description: 'Cadre de la piece : [ymin, xmin, ymax, xmax] de 0 a 1000'}
    },
    required: ['nom', 'categorie', 'box_2d']
  }},
  visages: {type: 'array', description: 'Cadre de chaque visage visible', items: {
    type: 'object',
    properties: {box_2d: {type: 'array', items: {type: 'integer'}, description: '[ymin, xmin, ymax, xmax] de 0 a 1000'}},
    required: ['box_2d']
  }}},
  required: ['pieces', 'visages']
};
function detecter_(photo) {
  photo = photoPropre_(photo);
  if (!photo) throw new Error('ajoute une photo');
  CHRONO_ = {};
  var t = Date.now();
  var r = appelIA_({modeles: GEMINI_MODELES, image: photo, schema: SCHEMA_PIECES, max: 3000,
    systeme: 'Tu reperes les pieces de mode portees ou visibles sur une photo.',
    texte: 'Liste chaque piece de mode bien visible : vetements, chaussures, sacs et accessoires (ceinture, lunettes, ' +
      'bijoux, chapeau, echarpe, montre). Une ligne par piece (les deux chaussures = une piece). Ignore les pieces ' +
      'coupees ou trop petites pour etre reconnues. Pour chacune, donne son cadre box_2d [ymin, xmin, ymax, xmax] ' +
      'normalise de 0 a 1000. Le nom dit seulement le type, la couleur et la matiere : pas de « sans manches », ' +
      '« manches courtes », « court », « col V »... (03/12 : un pull a manches nomme « pull sans manches »). Au plus ' + PIECES_MAX + ' pieces, les plus visibles d\'abord. Donne aussi, dans visages, le cadre ' +
      'box_2d de chaque visage humain visible (meme partiel), pour qu\'il soit floute ; liste vide s\'il n\'y en a pas.'});
  chrono_('detection', t);
  var pieces = ((r.json || {}).pieces || []).map(function (p) {
    var b = (Array.isArray(p.box_2d) ? p.box_2d : []).map(function (v) { return borne_(v, 0, 1000); });
    if (b.length !== 4) return null;
    var y0 = Math.min(b[0], b[2]), y1 = Math.max(b[0], b[2]), x0 = Math.min(b[1], b[3]), x1 = Math.max(b[1], b[3]);
    if ((y1 - y0) * (x1 - x0) < 1500) return null; // moins de 0,15 % de l'image : illisible
    // filet : le nom devient la consigne prioritaire de l'analyse, un detail invente s'y propage
    var nom = String(p.nom || p.categorie || 'piece').replace(/\s*(sans manches?|a manches? (courtes?|longues?)|manches? (courtes?|longues?)|[aà] col (en )?[vV]|col (en )?[vV])\b/gi, '')
      .replace(/\s+/g, ' ').trim() || String(p.categorie || 'piece');
    return {nom: nom.slice(0, 80), categorie: String(p.categorie || '').slice(0, 40),
      box: [y0, x0, y1, x1]};
  }).filter(Boolean).slice(0, PIECES_MAX);
  var cadre = function (v) {
    var b = (Array.isArray(v && v.box_2d) ? v.box_2d : []).map(function (x) { return borne_(x, 0, 1000); });
    return b.length === 4 ? [Math.min(b[0], b[2]), Math.min(b[1], b[3]), Math.max(b[0], b[2]), Math.max(b[1], b[3])] : null;
  };
  var visages = ((r.json || {}).visages || []).map(cadre).filter(Boolean).slice(0, 10);
  return {pieces: pieces, visages: visages, chrono: CHRONO_};
}

// ---------------------------------------------------------------------------
// 2. Recolte des candidats : Google Lens, Google Shopping, recherche Gemini
// ---------------------------------------------------------------------------
// entiere : photo complete d une tenue, cherchee AUSSI par Lens (la piece decoupee seule ne retrouvait plus
// le lookbook Golf le Fleur, 03/12) ; 1 requete de plus.
// 04/12 (demande du user : premiers resultats vite, la suite apres) : o.phase 1 = Vision + Lens/Shopping seulement,
// rend en plus o.etat (candidats bruts...) ; o.phase 2 (avec o.etat) = marque, Brave, assouplissement.
function chercher_(produit, photo, db, entiere, o) {
  o = o || {};
  var phase = o.phase || 0;
  db = db || loadDb();
  var pays = db.reglages.pays || 'fr';
  var notes = [], sources = [], cands = [];
  photo = photoPropre_(photo);

  // 02/12 : chaque source pour ce qu'elle fait le mieux (choix du user) :
  //  - Vision Web Detection (gratuit, ~1000/mois) : pages a photo EXACTE + indices de marque -> l'original ;
  //    remplace « Lens photo exacte » (1 credit SerpApi de moins par recherche photo)
  //  - Gemini : marque probable et vrai nom de l'article d'apres ces pages ; puis classement
  //  - SerpApi (250/mois) : Lens visuel (dupes ressemblants avec prix) + Shopping (prix)
  //  - Brave (450/mois civil) : complement texte ; relais de Shopping et de la recherche de marque si SerpApi est vide
  var serp = serpDispo_(), vision = visionDispo_(), brave = braveDispo_(), lens2 = lens2Dispo_();
  var serpActif = !!serp.cle && !(serp.reste >= 0 && serp.reste < SERP_PAR_RECHERCHE + SERP_RESERVE);
  DIAG_.push({quotaSerpApi: serp.cle ? serp.reste : 'pas de cle', vision: vision.cle ? vision.reste : 'pas de cle',
    brave: brave.cle ? brave.reste : 'pas de cle', image: produit.image ? 'oui' : 'non', requete: produit.requete || ''});
  if (!serp.cle) notes.push('Google Lens et Shopping inactifs (pas de clé SerpApi).');
  else if (!serpActif) notes.push('Quota SerpApi du mois épuisé' + (brave.cle ? ' : Brave prend le relais.' : ' : recherche Gemini seule.'));
  entiere = photoPropre_(entiere);
  var photoExacte = entiere || photo, servis = 0, shoppingOk = false, indicesImage = [];
  var fichier = null, fichier2 = null, lensEchec = false, imgUrl = '', servisAvant = 0;
  if (phase === 2) { // suite : ce que la 1re phase a deja recolte
    var et = o.etat || {};
    cands = et.cands || []; indicesImage = et.indices || []; shoppingOk = !!et.shoppingOk;
    servis = servisAvant = Number(et.servis) || 0;
    if (et.entiere) entiere = true; // pas d'assouplissement Shopping, comme en une fois
    notes = (et.notes || []).slice(); sources = (et.sources || []).slice();
  }
  try {
    // 1. Vision : la photo entiere (ou la piece) telle quelle
    var visionOk = false;
    if (phase !== 2 && vision.cle && vision.reste > 0 && (photoExacte || produit.image)) {
      var tv0 = Date.now(), vw = visionWeb_(vision.cle, photoExacte, photoExacte ? '' : produit.image);
      chrono_('vision', tv0);
      if (vw.erreur) notes.push('Recherche par image (Vision) : ' + vw.erreur);
      else {
        visionOk = true;
        cands = cands.concat(vw.pages);
        indicesImage = vw.indices;
        DIAG_.push({visionIndices: vw.indices, visionPages: vw.pages.slice(0, 8).map(function (c) { return hote_(c.url) + ' : ' + String(c.titre).slice(0, 60); })});
        sources.push('Vision photo exacte (' + vw.pages.length + ')');
      }
    }
    // 2. SerpApi : Lens visuel + Shopping (+ Lens exact seulement sans Vision)
    var shopping2Differe = false;
    if (serpActif && phase !== 2) {
      imgUrl = produit.image;
      if (!imgUrl && photo) { var tf = Date.now(); fichier = photoPublique_(photo); imgUrl = fichier.url; chrono_("photoDrive", tf); }
      if (!imgUrl) notes.push('Google Lens non lancé : pas d\'image de l\'article (le site bloque la lecture de sa page). Ajoute une capture du vêtement seul pour l\'activer.');
      var lots = [];
      if (imgUrl) lots.push({nom: 'Google Lens', params: paramsLens_(imgUrl, pays), lire: lireLens_});
      if (entiere && !visionOk && !vision.cle) { // 03/12 : Vision fait ce travail des que sa cle existe
        // 03/12 : correspondances EXACTES de la photo entiere (lookbook de la marque, revendeurs)
        fichier2 = photoPublique_(entiere);
        lots.push({nom: 'Google Lens photo exacte', params: paramsLens_(fichier2.url, pays, 'exact_matches'), lire: lireLens_});
      }
      // 03/12 (economie, choix du user) : photo -> Lens + Shopping (2 credits) ; piece de tenue -> Lens seul (1) ;
      // texte seul -> 2 Shopping (2). La 2e requete, la recherche de la marque et l'assouplissement passent par Brave.
      if (produit.requete && !(entiere && imgUrl)) lots.push({nom: 'Google Shopping', params: paramsShopping_(produit, pays), lire: lireShopping_});
      if (produit.requete2 && !imgUrl) lots.push({nom: 'Google Shopping 2', params: paramsShopping_(produit, pays, produit.requete2), lire: lireShopping_});
      lots = lots.slice(0, entiere ? SERP_TENUE : SERP_PAR_RECHERCHE);
      var ts = Date.now(), repsSerp = serpLot_(serp.cle, lots.map(function (l) { return l.params; }));
      chrono_('lensShopping', ts);
      servis += lots.length;
      repsSerp.forEach(function (r, i) {
        if (r.erreur) { notes.push(lots[i].nom + ' : ' + r.erreur); return; }
        var l = lots[i].lire(r.o);
        cands = cands.concat(l);
        sources.push(lots[i].nom + (/Shopping/.test(lots[i].nom) ? ' « ' + lots[i].params.q + ' »' : '') + ' (' + l.length + ')');
        if (/Shopping/.test(lots[i].nom)) shoppingOk = true;
      });
      // 03/12 : Lens revient parfois vide pour la meme photo (« hasn't returned any results ») alors qu'il donne
      // 24 articles juste avant : un 2e essai (1 credit), Lens etant la meilleure source
      var iLens = lots.map(function (l) { return l.nom; }).indexOf('Google Lens');
      if (iLens >= 0 && repsSerp[iLens].erreur) lensEchec = true;
      if (iLens >= 0 && !repsSerp[iLens].erreur && !lots[iLens].lire(repsSerp[iLens].o).length && serp.reste > servis) {
        var rl = serpLot_(serp.cle, [Object.assign({}, lots[iLens].params, {no_cache: 'true'})])[0]; // le cache SerpApi rendrait le meme vide
        servis += 1;
        var ll = rl.erreur ? [] : lireLens_(rl.o);
        cands = cands.concat(ll);
        sources.push('Google Lens 2e essai (' + ll.length + ')');
        // 03/12 (demande du user) : sans Lens les resultats sont mauvais -> pas de resultat du tout, a relancer
        if (!ll.length) lensEchec = true;
      }
    }
    // 03/12 (choix du user) : Lens de secours chez SearchApi (SEARCHAPI_KEY) quand SerpApi Lens echoue, revient
    // vide ou n'a plus de quota. Seulement avec une image (Lens ne cherche pas sur du texte).
    var lensAttendu = phase !== 2 && (lensEchec || (!serpActif && (photo || produit.image)));
    if (lensAttendu && lens2.cle && lens2.reste > 0) {
      if (!imgUrl) imgUrl = produit.image || '';
      if (!imgUrl && photo) { if (!fichier) fichier = photoPublique_(photo); imgUrl = fichier.url; }
      var tl2 = Date.now(), r2 = lens2_(lens2.cle, imgUrl, pays);
      chrono_('lensSecours', tl2);
      if (r2.erreur) notes.push('Google Lens de secours : ' + r2.erreur);
      else {
        cands = cands.concat(r2.liste);
        sources.push('Google Lens secours (' + r2.liste.length + ')');
        if (r2.liste.length) lensEchec = false;
      }
    }
    // 03/12 (demande du user) : sans Lens les resultats sont mauvais -> pas de resultat du tout, a relancer
    if (lensEchec) throw new Error('Google Lens n\'a rien renvoyé pour cette photo (raté passager de Google). Relance la recherche dans une minute.');
    // 04/12 : 1re phase -> on rend deja ce qu'on a (s'il y a de quoi montrer), la suite viendra par « suite »
    if (phase === 1) {
      var etat = JSON.stringify({cands: cands, indices: indicesImage, shoppingOk: shoppingOk, servis: servis, notes: notes, sources: sources, entiere: !!entiere});
      for (var nk = cands.length; etat.length > 90000 && nk > 10; nk -= 10) { // cache Apps Script : 100 Ko par valeur
        etat = JSON.stringify({cands: cands.slice(0, nk - 10), indices: indicesImage, shoppingOk: shoppingOk, servis: servis, notes: notes, sources: sources, entiere: !!entiere});
      }
      var r1 = finRecolte_(JSON.parse(etat).cands, produit, notes.slice(), sources.slice(), true, pays);
      if (r1.candidats.length >= PHASE1_MIN) { r1.etat = etat; return r1; }
      DIAG_.push({phase1: 'trop peu (' + r1.candidats.length + ') : recherche complete d\'un coup'});
    }
    // 3. Gemini : marque probable et nom courant de l'article, d'apres les pages a photo exacte (03/12)
    var id = null, dejaLa = false, requeteTitres = '';
    var exacts = cands.filter(function (c) { return c.exact; });
    if (!produit.marque && (exacts.length >= 2 || (exacts.length && indicesImage.length))) {
      try {
        var tm = Date.now(), ident = marqueProbable_(produit, exacts, indicesImage);
        id = ident && ident.marque ? ident : null;
        requeteTitres = ident ? ident.requete : '';
        chrono_('marque', tm);
        DIAG_.push({marqueProbable: id ? id.marque + ' (' + id.confiance + ')' : 'aucune', requeteTitres: requeteTitres});
        // 02/12 (economie) : la marque a deja une fiche boutique parmi les candidats -> pas de recherche ciblee
        dejaLa = !!id && cands.some(function (c) {
          return !c.exact && memeMarque_(id.marque, [c.titre, c.marque, c.marchand, hote_(c.url)].join(' ')) && (c.prix > 0 || memeMarque_(id.marque, hote_(c.url)));
        });
        if (id) produit.marqueProbable = id.marque;
        if (dejaLa) DIAG_.push({rechercheMarque: 'inutile, deja dans les candidats'});
      } catch (errM) { notes.push('Marque non identifiée : ' + errM.message); }
    }
    var rq2 = requeteTitres && norm_(requeteTitres) !== norm_(produit.requete) ? requeteTitres : produit.requete2;
    // 4. Recherche de la marque + 2e requete : Brave (03/12 : plus de credit SerpApi pour ca)
    var lots2 = [];
    if (serpActif && !brave.cle) {
      if (id && !dejaLa) { var pm = paramsMarque_(produit, id, pays); lots2.push({nom: 'Google « ' + pm.q + ' »', params: pm, lire: lireOrganique_, marque: id.marque}); }
      if (shopping2Differe) lots2.push({nom: 'Google Shopping 2', params: paramsShopping_(produit, pays, rq2), lire: lireShopping_});
      if (lots2.length) {
        var t2 = Date.now(), reps2 = serpLot_(serp.cle, lots2.map(function (l) { return l.params; }));
        chrono_('rechercheMarque', t2);
        servis += lots2.length;
        reps2.forEach(function (r, i) {
          var lo = lots2[i];
          if (r.erreur) { notes.push((lo.marque ? 'Recherche ' + lo.marque : lo.nom) + ' : ' + r.erreur); return; }
          var l = lo.lire(r.o);
          cands = cands.concat(l);
          sources.push(lo.nom + (/Shopping/.test(lo.nom) ? ' « ' + lo.params.q + ' »' : '') + ' (' + l.length + ')');
          if (/Shopping/.test(lo.nom)) shoppingOk = true;
        });
      }
    }
    if (brave.cle) {
      // complement : 1 requete ; relais (SerpApi vide) : requete + 2e requete (titres) + recherche de la marque
      var qb = [{q: produit.requete}];
      {
        // 03/12 : la 2e requete passe par la recherche d'images Brave : des fiches avec photo (les pages web en ont peu)
        qb.push({q: rq2 || produit.requete, images: true});
        // 03/12 (demande du user) : Zalando, Zalando Prive, Veepee et Vinted (operateur OR de Brave : une seule requete)
        if (produit.requete) qb.push({q: produit.requete + ' (site:zalando.fr OR site:zalando-prive.fr OR site:veepee.fr OR site:vinted.fr)'});
        // 03/12 : marque entre guillemets (« Golf le Fleur » sans guillemets ramenait des pulls de golf Decathlon)
        if (id && !dejaLa) qb.push({q: '"' + id.marque + '" ' + paramsMarque_(produit, id, pays).q.slice(id.marque.length).trim(), marque: true});
        // 03/12 : l'original d'occasion (le user attendait l'annonce eBay) : marque + type d'article sur eBay,
        // Vinted et Vestiaire Collective (operateur OR de Brave : une seule requete)
        if (id) qb.push({q: '"' + id.marque + '" ' + (produit.categorie || produit.nom || '') +
          ' (site:ebay.fr OR site:vinted.fr OR site:vestiairecollective.com)', marque: true});
      }
      // 03/12 : sans le genre, Brave renvoyait des pulls femme pour un pull homme
      var gb = produit.genre === 'femme' || produit.genre === 'homme' ? produit.genre : '';
      qb.forEach(function (x) { if (gb && x.q && !new RegExp('\\b' + gb + '\\b', 'i').test(norm_(x.q))) x.q += ' ' + gb; });
      qb = qb.filter(function (x) { return x.q; }).slice(0, Math.max(0, brave.reste));
      if (qb.length) {
        var tb = Date.now(), rb = braveLot_(brave.cle, qb, pays);
        chrono_('brave', tb);
        rb.forEach(function (r, i) {
          if (r.erreur) { notes.push('Brave : ' + r.erreur); return; }
          var lb = qb[i].images ? lireBraveImages_(r.o) : lireBrave_(r.o);
          if (qb[i].marque) lb.forEach(function (c) { c.marqueCible = true; });
          cands = cands.concat(lb);
          sources.push('Brave ' + (qb[i].images ? 'images ' : '') + '« ' + qb[i].q + ' » (' + lb.length + ')');
        });
        completerPhotos_(cands);
      } else notes.push('Brave : plafond mensuel atteint (' + BRAVE_MOIS_MAX + ' requêtes, pour rester dans le crédit gratuit).');
    }
    // 02/12 : une photo de star reprise par 18 magazines remplissait le classement ; elles ont servi a trouver
    // la marque et le nom de l'article -> 6 pages a photo exacte sans prix au plus
    var nbExSansPrix = 0;
    cands = cands.filter(function (c) { return !(c.exact && !(c.prix > 0)) || ++nbExSansPrix <= EXACTS_SANS_PRIX_MAX; });
    // 5. Assouplissement Shopping (choix du user 02/12), 1 palier au plus
    if (serpActif) {
      var paliers = shoppingOk ? paliersShopping_(produit, pays) : [], n = 0;
      while (paliers.length && n < ASSOUPLIR_MAX && servis < SERP_PAR_RECHERCHE && !entiere && dedoublonne_(cands, produit).length < SEUIL_CANDIDATS) {
        var pa = paliers.shift(), r2 = serpLot_(serp.cle, [pa.params])[0];
        n++; servis++;
        if (r2.erreur) { notes.push('Google Shopping assoupli : ' + r2.erreur); break; }
        var l2 = lireShopping_(r2.o);
        l2.forEach(function (c) { c.assoupli = n; });
        cands = cands.concat(l2);
        sources.push('Shopping assoupli ' + n + ' « ' + pa.params.q + ' »' + (pa.params.max_price ? '' : ' sans plafond de prix') + ' (' + l2.length + ')');
      }
      if (n) notes.push('Recherche assouplie en ' + n + ' palier(s) : les critères stricts donnaient trop peu d\'articles.');
    }
  } finally {
    if (servis - servisAvant) consommeSerp_(servis - servisAvant);
    if (fichier) { try { fichier.fichier.setTrashed(true); } catch (e2) {} }
    if (fichier2) { try { fichier2.fichier.setTrashed(true); } catch (e3) {} }
  }

  return finRecolte_(cands, produit, notes, sources, false, pays);
}
// fin commune des phases : recherche Gemini eventuelle, doublons, filtres, liens IA, ordre
function finRecolte_(cands, produit, notes, sources, rapide, pays) {
  if (!rapide && modelesRecherche_().length) { // seulement le jour ou la veille a trouve une recherche Google gratuite
    try {
      var g = rechercheGemini_(produit, pays);
      cands = cands.concat(g.articles);
      sources.push('Recherche Gemini (' + g.articles.length + ')');
      if (g.note) notes.push(g.note);
    } catch (err) { notes.push('Recherche Gemini : ' + err.message); }
  }

  cands = dedoublonne_(cands, produit);
  var avant = cands.length;
  cands = cands.filter(function (c) { return !mauvaisGenre_(c, produit) && !pageCategorie_(c) && !horsEurope_(c); });
  if (avant - cands.length) DIAG_.push({ecartesAvantClassement: avant - cands.length});
  // seuls les liens proposes par l'IA sont ouverts ici (lien mort = article invente) ; les prix des
  // autres sont verifies apres l'affichage (verifierRecherche_)
  var tv = Date.now(), v = verifierPages_(cands, function (c) { return c.origine === 'ia'; });
  chrono_('pagesIa', tv);
  if (v.ecartes) notes.push(v.ecartes + ' article(s) proposé(s) par l\'IA écarté(s) : page introuvable.');
  cands = ordonne_(v.candidats).slice(0, CANDIDATS_MAX);
  if (!cands.length && produit.requete) notes.push('Requête Shopping utilisée : « ' + produit.requete + ' ».');
  return {candidats: cands, notes: notes, sources: sources};
}

function serpDispo_() {
  var sp = PropertiesService.getScriptProperties(), cle = sp.getProperty(pS_('SERPAPI_KEY'));
  if (!cle) return {cle: ''};
  var reste = Number(sp.getProperty(pS_('SERP_RESTE'))), quand = Number(sp.getProperty(pS_('SERP_RESTE_T')) || 0);
  if (isNaN(reste) || Date.now() - quand > 6 * 3600 * 1000) reste = majQuotaSerp_(cle);
  return {cle: cle, reste: reste};
}
// Account API : gratuite, ne compte pas dans le quota
function majQuotaSerp_(cle) {
  var sp = PropertiesService.getScriptProperties();
  try {
    var rep = UrlFetchApp.fetch('https://serpapi.com/account.json?api_key=' + encodeURIComponent(cle), {muteHttpExceptions: true});
    var a = JSON.parse(rep.getContentText() || '{}');
    var reste = a.total_searches_left != null ? Number(a.total_searches_left) : Number(a.plan_searches_left);
    if (rep.getResponseCode() === 200 && !isNaN(reste)) {
      sp.setProperty(pS_('SERP_RESTE'), String(reste));
      sp.setProperty(pS_('SERP_RESTE_T'), String(Date.now()));
      if (a.searches_per_month) sp.setProperty(pS_('SERP_MOIS'), String(a.searches_per_month));
      return reste;
    }
  } catch (err) {}
  return -1;
}
// Le quota restant est relu au plus toutes les 6 h (Account API) ; entre-temps on le decompte ici.
function consommeSerp_(n) {
  var sp = PropertiesService.getScriptProperties(), brut = sp.getProperty(pS_('SERP_RESTE')), r = Number(brut);
  if (brut !== null && !isNaN(r) && r >= 0) sp.setProperty(pS_('SERP_RESTE'), String(Math.max(0, r - n)));
}
// ---------------------------------------------------------------------------
// Brave Search API (02/12) : 5 $ de credit offert par mois (~1000 requetes), carte du user au-dela.
// Cle BRAVE_API_KEY (proprietes du script). Le mois de facturation Brave ne suit pas le mois civil : 450 par
// mois civil -> 900 au plus sur n'importe quel cycle Brave (a cheval sur 2 mois civils), soit 4,50 $ < 5 $ offerts.
// ---------------------------------------------------------------------------
var BRAVE_MOIS_MAX = 450;
function moisBrave_() { return 'BRAVE_N_' + Utilities.formatDate(new Date(), TZ, 'yyyy-MM'); }
function braveDispo_() {
  var sp = PropertiesService.getScriptProperties(), cle = sp.getProperty('BRAVE_API_KEY');
  if (!cle) return {cle: ''};
  return {cle: cle, reste: BRAVE_MOIS_MAX - Number(sp.getProperty(moisBrave_()) || 0)};
}
function braveLot_(cle, requetes, pays) {
  var sp = PropertiesService.getScriptProperties(), k = moisBrave_();
  sp.setProperty(k, String(Number(sp.getProperty(k) || 0) + requetes.length)); // compte avant l'appel : jamais au-dela
  var reps;
  try {
    reps = UrlFetchApp.fetchAll(requetes.map(function (r) {
      var q = typeof r === 'string' ? r : r.q, pa = '?q=' + encodeURIComponent(q) + '&country=' + String(pays || 'fr').toUpperCase() + '&search_lang=fr';
      return {url: r.images ? 'https://api.search.brave.com/res/v1/images/search' + pa + '&count=40&safesearch=strict'
        : 'https://api.search.brave.com/res/v1/web/search' + pa + '&count=20&safesearch=moderate&result_filter=web',
        headers: {'X-Subscription-Token': cle, 'Accept': 'application/json'}, muteHttpExceptions: true};
    }));
  } catch (e) { return requetes.map(function () { return {erreur: String(e.message || e).slice(0, 120)}; }); }
  return reps.map(function (r) {
    var code = r.getResponseCode(), o = {};
    try { o = JSON.parse(r.getContentText() || '{}'); } catch (e2) {}
    DIAG_.push({moteur: 'brave', http: code, nb: ((o.web || {}).results || o.results || []).length});
    if (code !== 200) return {erreur: 'HTTP ' + code + (code === 429 ? ' (limite Brave)' : code === 401 || code === 403 ? ' (cle refusee)' : '')};
    return {o: o};
  });
}
function lireBrave_(o) {
  return ((o.web || {}).results || []).filter(function (x) { return x.url && !HORS_BOUTIQUE.test(hote_(x.url)); }).slice(0, 15).map(function (x) {
    var pr = (x.product || {}).price || ((x.product_cluster || [])[0] || {}).price;
    var prix = prixTexte_(pr) || prixDansTexte_([x.description].concat(x.extra_snippets || []).join(' | '));
    return cand_({titre: String(x.title || '').replace(/<[^>]+>/g, ''), marchand: (x.profile || {}).name || hote_(x.url), url: x.url,
      image: (x.thumbnail || {}).src || (x.thumbnail || {}).original || '', prix: prix, origine: 'brave'});
  }).filter(function (c) { return c.url && c.titre; });
}
// 03/12 : La Redoute, Kiabi, Amazon... refusent la lecture de leur page -> prix lu dans l'extrait de Brave
// (« 29,99 € »), hors « dès 50 € », « livraison », « au lieu de »...
function prixDansTexte_(t) {
  t = decode_(String(t || '').replace(/<[^>]+>/g, ' ')).replace(/[\s ]+/g, ' ');
  var re = /(?:€|EUR)\s?(\d{1,4}(?:[.,]\d{1,2})?)(?![\d%])|(^|[^\d.,])(\d{1,4}(?:[.,]\d{1,2})?)\s?(?:€|EUR\b)/gi, m;
  while ((m = re.exec(t))) {
    var v = Number(String(m[1] || m[3]).replace(',', '.')), avant = t.slice(Math.max(0, m.index - 30), m.index + (m[2] || '').length);
    if (v >= 3 && !/(d[eè]s|partir|livraison|offert|[eé]conomi|r[eé]duction|remise|lieu de|achat de|minimum)\s*\S*\s*$/i.test(avant)) return v;
  }
  return 0;
}
// 03/12 : recherche d'images Brave -> fiches avec photo (page d'origine + vignette)
function lireBraveImages_(o) {
  var vus = {};
  return (o.results || []).filter(function (x) {
    var h = x.url && hote_(x.url);
    if (!h || HORS_BOUTIQUE.test(h) || vus[cleUrl_(x.url)]) return false;
    vus[cleUrl_(x.url)] = true;
    return true;
  }).slice(0, 20).map(function (x) {
    return cand_({titre: String(x.title || '').replace(/<[^>]+>/g, ''), marchand: x.source || hote_(x.url), url: x.url,
      image: (x.thumbnail || {}).src || (x.properties || {}).url || '', origine: 'brave'});
  }).filter(function (c) { return c.url && c.titre && c.image; });
}
// une page web sans vignette reprend celle de la meme page trouvee par la recherche d'images
function completerPhotos_(cands) {
  var im = {};
  cands.forEach(function (c) { if (c.image) im[cleUrl_(c.url)] = c.image; });
  cands.forEach(function (c) { if (!c.image && im[cleUrl_(c.url)]) c.image = im[cleUrl_(c.url)]; });
}
// ---------------------------------------------------------------------------
// Google Cloud Vision, Web Detection (02/12) : pages qui montrent la meme photo + ce qu'elle reconnait.
// 1000 unites gratuites par mois civil (facturation Google au mois civil) ; plafond ici 900. Cle VISION_API_KEY.
// ---------------------------------------------------------------------------
var VISION_MOIS_MAX = 900;
function moisVision_() { return 'VISION_N_' + Utilities.formatDate(new Date(), TZ, 'yyyy-MM'); }
function visionDispo_() {
  var sp = PropertiesService.getScriptProperties(), cle = sp.getProperty('VISION_API_KEY');
  if (!cle) return {cle: ''};
  return {cle: cle, reste: VISION_MOIS_MAX - Number(sp.getProperty(moisVision_()) || 0)};
}
function visionWeb_(cle, photo, imageUrl) {
  var sp = PropertiesService.getScriptProperties(), k = moisVision_();
  sp.setProperty(k, String(Number(sp.getProperty(k) || 0) + 1)); // compte avant l'appel : jamais au-dela
  var image = photo ? {content: photo.data} : {source: {imageUri: imageUrl}};
  var rep, o = {};
  try {
    rep = UrlFetchApp.fetch('https://vision.googleapis.com/v1/images:annotate?key=' + encodeURIComponent(cle), {
      method: 'post', contentType: 'application/json', muteHttpExceptions: true,
      payload: JSON.stringify({requests: [{image: image, features: [{type: 'WEB_DETECTION', maxResults: 30}]}]})
    });
    o = JSON.parse(rep.getContentText() || '{}');
  } catch (e) { return {erreur: String(e.message || e).slice(0, 120)}; }
  var code = rep.getResponseCode(), r0 = (o.responses || [])[0] || {};
  var w = r0.webDetection || {};
  DIAG_.push({moteur: 'vision', http: code, pages: (w.pagesWithMatchingImages || []).length, erreur: (o.error || r0.error || {}).message || ''});
  if (code !== 200 || r0.error) return {erreur: 'HTTP ' + code + ' ' + String((o.error || r0.error || {}).message || '').slice(0, 100)};
  return lireVision_(w);
}
function lireVision_(w) {
  var pages = (w.pagesWithMatchingImages || []).filter(function (x) { return x.url && !HORS_BOUTIQUE.test(hote_(x.url)); }).slice(0, 24).map(function (x) {
    var im = (x.fullMatchingImages || x.partialMatchingImages || [])[0] || {};
    var c = cand_({titre: String(x.pageTitle || '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim() || hote_(x.url),
      marchand: hote_(x.url).replace(/^www\./, ''), url: x.url, image: im.url || '', origine: 'vision'});
    c.exact = true;
    return c;
  }).filter(function (c) { return c.url && c.titre; });
  var indices = (w.bestGuessLabels || []).map(function (l) { return l.label; })
    .concat((w.webEntities || []).filter(function (e) { return e.description && e.score >= 0.4; }).map(function (e) { return e.description; }))
    .filter(Boolean).slice(0, 10);
  return {pages: pages, indices: indices};
}
function urlSerp_(cle, params) {
  params.api_key = cle;
  return 'https://serpapi.com/search.json?' + Object.keys(params).map(function (k) { return k + '=' + encodeURIComponent(params[k]); }).join('&');
}
// Plusieurs requetes SerpApi en parallele -> [{o} ou {erreur}]
function serpLot_(cle, listeParams) {
  if (!listeParams.length) return [];
  var req = listeParams.map(function (p) { return {url: urlSerp_(cle, p), muteHttpExceptions: true}; });
  var reps;
  try { reps = UrlFetchApp.fetchAll(req); }
  catch (err) { return req.map(function () { return {erreur: String(err.message || err).slice(0, 140)}; }); }
  reps.forEach(function (r, i) { console.log("[sosie] serpapi " + listeParams[i].engine + " HTTP " + r.getResponseCode()); });
  return reps.map(function (r, i) {
    var d = {moteur: listeParams[i].engine, q: listeParams[i].q || '', http: r.getResponseCode()};
    try {
      var o = lireSerp_(r);
      d.cles = Object.keys(o).filter(function (k) { return /result|error|information/.test(k); }).join(',');
      if (o.error) d.messageGoogle = String(o.error).slice(0, 120);
      var premier = (o.shopping_results || o.visual_matches || o.local_results || [])[0];
      if (premier) {
        d.nb = (o.shopping_results || o.visual_matches || o.local_results).length;
        d.champs = Object.keys(premier).join(',');
        d.exempleLien = String(premier.product_link || premier.link || '').slice(0, 140);
        d.lienAccepte = !!urlPropre_(premier.product_link || premier.link);
      }
      DIAG_.push(d);
      return {o: o};
    } catch (err) { d.erreur = err.message; DIAG_.push(d); return {erreur: err.message}; }
  });
}
function serpApi_(cle, params) {
  return lireSerp_(UrlFetchApp.fetch(urlSerp_(cle, params), {muteHttpExceptions: true}));
}
function lireSerp_(rep) {
  var o = {};
  try { o = JSON.parse(rep.getContentText() || '{}'); } catch (err) {}
  if (rep.getResponseCode() === 401) throw new Error('cle SerpApi refusee');
  if (rep.getResponseCode() === 429) throw new Error('quota SerpApi atteint');
  if (o.error && !/hasn't returned any results|no results/i.test(o.error)) throw new Error(String(o.error).slice(0, 140));
  if (rep.getResponseCode() !== 200 && !o.error) throw new Error('HTTP ' + rep.getResponseCode());
  return o;
}
// ---------------------------------------------------------------------------
// Lens de secours : SearchApi.io (cle SEARCHAPI_KEY). 100 requetes offertes a l'inscription : compteur TOTAL
// (pas mensuel) en propriete LENS2_N, jamais au-dela de LENS2_MAX -> jamais de facture.
// ---------------------------------------------------------------------------
var LENS2_MAX = 100;
function lens2Dispo_() {
  var sp = PropertiesService.getScriptProperties(), cle = sp.getProperty('SEARCHAPI_KEY');
  if (!cle) return {cle: ''};
  return {cle: cle, reste: LENS2_MAX - Number(sp.getProperty('LENS2_N') || 0)};
}
function lens2_(cle, imgUrl, pays) {
  if (!imgUrl) return {erreur: 'pas d\'image'};
  var sp = PropertiesService.getScriptProperties();
  sp.setProperty('LENS2_N', String(Number(sp.getProperty('LENS2_N') || 0) + 1)); // compte avant l'appel
  var r;
  try {
    r = UrlFetchApp.fetch('https://www.searchapi.io/api/v1/search?engine=google_lens&search_type=visual_matches&hl=fr&country=' +
      encodeURIComponent(String(pays || 'fr').toLowerCase()) + '&url=' + encodeURIComponent(imgUrl),
      {headers: {Authorization: 'Bearer ' + cle}, muteHttpExceptions: true});
  } catch (e) { return {erreur: String(e.message || e).slice(0, 120)}; }
  var code = r.getResponseCode(), o = {};
  try { o = JSON.parse(r.getContentText() || '{}'); } catch (e2) {}
  DIAG_.push({moteur: 'searchapi lens', http: code, nb: (o.visual_matches || []).length});
  if (code !== 200) {
    if (code === 401 || code === 402 || code === 403) sp.setProperty('LENS2_N', String(LENS2_MAX)); // cle refusee / credits finis
    return {erreur: 'HTTP ' + code + (code === 401 || code === 403 ? ' (cle refusee)' : code === 402 ? ' (credits epuises)' : '')};
  }
  return {liste: lireLens2_(o)};
}
function deviseTexte_(t) {
  t = String(t || '');
  return /€/.test(t) ? 'EUR' : /£/.test(t) ? 'GBP' : /CHF/.test(t) ? 'CHF' : /HK\$/.test(t) ? 'HKD' : /\$/.test(t) ? 'USD' : '';
}
function lireLens2_(o) {
  return (o.visual_matches || []).filter(function (m) { return !HORS_BOUTIQUE.test(hote_(m.link)); }).slice(0, 24).map(function (m) {
    var stock = String(m.stock_information || '');
    return cand_({titre: m.title, marchand: m.source, url: m.link, image: m.thumbnail || (m.image || {}).link,
      prix: m.extracted_price, devise: m.currency || deviseTexte_(m.price), origine: 'lens',
      enStock: /out of stock|rupture|épuisé|indisponible/i.test(stock) ? false : undefined});
  }).filter(function (c) { return c.url && c.titre; });
}
// Lens renvoie aussi Pinterest, Instagram, des blogs... : seules les boutiques nous interessent.
var HORS_BOUTIQUE = /(^|\.)(pinterest\.[a-z.]+|instagram\.com|facebook\.com|youtube\.com|tiktok\.com|reddit\.com|x\.com|twitter\.com|wikipedia\.org|blogspot\.[a-z.]+|wordpress\.com|medium\.com|tumblr\.com|threads\.net|lemon8-app\.com|weheartit\.com)$/;
function paramsLens_(imgUrl, pays, type) { return {engine: 'google_lens', type: type || 'visual_matches', url: imgUrl, hl: 'fr', country: pays, safe: 'active'}; }
function lireLens_(o) {
  var exacts = (o.exact_matches || []).map(function (m) { m.exact = true; return m; });
  return exacts.concat(o.visual_matches || []).filter(function (m) { return !HORS_BOUTIQUE.test(hote_(m.link)); }).slice(0, 24).map(function (m) {
    var pr = m.price || {};
    var c = cand_({titre: m.title, marchand: m.source, url: m.link, image: m.thumbnail || m.image,
      prix: pr.extracted_value, devise: pr.currency, origine: 'lens', enStock: m.in_stock});
    if (m.exact) c.exact = true;
    return c;
  }).filter(function (c) { return c.url && c.titre; });
}
var SCHEMA_MARQUE = {
  type: 'object',
  properties: {
    marque: {type: 'string', description: 'Marque du VETEMENT (pas le magazine, le site ni la personne qui le porte), vide si inconnue'},
    modele: {type: 'string', description: 'Nom du modele s\'il est connu, sinon type + couleur en 3 a 5 mots'},
    confiance: {type: 'string', enum: ['haute', 'moyenne', 'faible']},
    requete: {type: 'string', description: 'Requete Google Shopping en francais, 3 a 6 mots, SANS marque ni nom de personne : le nom courant de l\'article tel que les titres le designent (« ballet flats » -> « ballerines homme cuir verni noir ») + genre + couleur'}
  },
  required: ['marque', 'modele', 'confiance', 'requete']
};
function marqueProbable_(produit, exacts, indices) {
  var liste = exacts.slice(0, 24).map(function (c) { return '- ' + c.titre + ' (' + hote_(c.url) + ')'; }).join('\n') +
    (indices && indices.length ? '\n\nCe que la recherche par image reconnait sur la photo : ' + indices.join(', ') : '');
  var r = appelIA_({modeles: GEMINI_MODELES, schema: SCHEMA_MARQUE, max: 1000,
    systeme: 'Tu es un expert mode. Tu identifies la marque d\'un vetement.',
    texte: 'Vetement recherche :\n' + descProduit_(produit) + '\n\nPages web qui montrent exactement la meme photo :\n' + liste +
      '\n\nDe quelle marque est probablement ce vetement ? Sers-toi des titres, de la personne qui le porte (sa ' +
      'propre marque, un createur dont elle est l\'egerie) et de tes connaissances. Confiance faible si tu devines.'});
  var j = r.json || {}, m = String(j.marque || '').trim().slice(0, 60);
  var rq = String(j.requete || '').trim().slice(0, 80);
  if (m) rq = rq.replace(new RegExp(echappeRe_(m), 'ig'), '').replace(/\s+/g, ' ').trim();
  if (!m || j.confiance === 'faible' || /^inconnu/i.test(m)) return rq ? {marque: '', requete: rq} : null;
  return {marque: m, modele: String(j.modele || '').trim().slice(0, 80), confiance: j.confiance, requete: rq};
}
function paramsMarque_(produit, id, pays) {
  var q = (id.marque + ' ' + (id.modele || [produit.categorie, produit.couleur].filter(Boolean).join(' '))).replace(/\s+/g, ' ').trim();
  return {engine: 'google', q: q, gl: pays, hl: 'fr', num: 10, safe: 'active'};
}
function lireOrganique_(o) {
  return (o.organic_results || []).filter(function (x) { return x.link && !HORS_BOUTIQUE.test(hote_(x.link)); }).slice(0, 10).map(function (x) {
    var c = cand_({titre: x.title, marchand: x.source || hote_(x.link), url: x.link, image: x.thumbnail, origine: 'google'});
    c.marqueCible = true;
    return c;
  }).filter(function (c) { return c.url && c.titre; });
}
// Plafond de prix : le budget de l'utilisateur s'il en a donne un (jamais assoupli), sinon le prix de
// l'article de depart + 5 % (retire au 1er palier d'assouplissement).
function budget_(produit) { var b = Number(produit.budget); return b > 0 ? Math.round(b) : 0; }
function plafondPrix_(produit) {
  var b = budget_(produit), ref = produit.prix > 0 && produit.devise === 'EUR' ? Math.ceil(produit.prix * 1.05) : 0;
  return b && ref ? Math.min(b, ref) : b || ref || 0;
}
function paramsShopping_(produit, pays, requete) {
  var g = produit.genre === 'femme' || produit.genre === 'homme' ? produit.genre : '', rq = requete || produit.requete;
  var q = (rq + (g && !new RegExp('\\b' + g + '\\b', 'i').test(rq) ? ' ' + g : '')).trim(); // pas « homme homme »
  var params = {engine: 'google_shopping', q: q, gl: pays, hl: 'fr', safe: 'active'};
  var plafond = plafondPrix_(produit);
  if (plafond) params.max_price = plafond;
  return params;
}
// Paliers d'assouplissement, du plus proche au plus large :
//  1. meme requete, sans plafond de prix (des articles un peu plus chers mais de meilleure qualite)
//  2. type + couleur (+ genre)
//  3. type (+ genre) seulement
function paliersShopping_(produit, pays) {
  var strict = paramsShopping_(produit, pays), g = produit.genre === 'femme' || produit.genre === 'homme' ? produit.genre : '';
  var vus = {}, out = [];
  var ajoute = function (q, plafond) {
    q = String(q || '').replace(/\s+/g, ' ').trim();
    var k = norm_(q) + '|' + (plafond || '');
    if (!q || vus[k]) return;
    vus[k] = true;
    var p = {engine: 'google_shopping', q: q, gl: pays, hl: 'fr', safe: 'active'};
    if (plafond) p.max_price = plafond;
    out.push({params: p});
  };
  vus[norm_(strict.q) + '|' + (strict.max_price || '')] = true;
  var b = budget_(produit) || null; // le budget reste un plafond a tous les paliers
  ajoute(strict.q, b);
  ajoute([produit.categorie, produit.couleur, g].filter(Boolean).join(' '), b);
  ajoute([produit.categorie, g].filter(Boolean).join(' '), b);
  return out;
}
// Selon la mise en page Google, les produits arrivent sous plusieurs cles.
function lireShopping_(o) {
  var tous = [].concat(o.shopping_results || [], o.inline_shopping_results || []);
  (o.categorized_shopping_results || []).forEach(function (c) { tous = tous.concat(c.shopping_results || []); });
  return tous.slice(0, 30).map(function (m) {
    var occasion = JSON.stringify(m.extensions || []).match(/occasion|reconditionn|second/i) || m.second_hand_condition;
    var prix = Number(m.extracted_price) > 0 ? Number(m.extracted_price) : prixTexte_(m.price);
    return cand_({titre: m.title, marchand: m.source, url: lienShopping_(m), image: m.thumbnail || m.serpapi_thumbnail,
      prix: prix, devise: 'EUR', origine: 'shopping', prixVerifie: prix > 0,
      note: occasion ? 'occasion' : '', avis: m.rating ? m.rating + '/5 (' + (m.reviews || 0) + ' avis)' : ''});
  }).filter(function (c) { return c.url && c.titre; });
}
// Depuis la nouvelle mise en page Google (constate le 02/12/2026 : 0 article lu sur une reponse
// pleine), les produits n'ont plus forcement de lien direct : on se rabat sur la fiche Google, puis
// sur une recherche Google Shopping « titre + boutique ».
function lienShopping_(m) {
  if (m.link || m.product_link) return m.link || m.product_link;
  if (!m.title) return '';
  return 'https://www.google.com/search?tbm=shop&q=' + encodeURIComponent(m.title + (m.source ? ' ' + m.source : ''));
}
function prixTexte_(t) {
  var m = String(t || '').replace(/\s/g, '').match(/(\d+(?:[.,]\d{1,2})?)/);
  return m ? Number(m[1].replace(',', '.')) : 0;
}

var SYS_RECHERCHE = 'Tu es un chasseur de bonnes affaires mode pour une personne qui vit au Luxembourg. Tu cherches sur ' +
  'le web des articles EN VENTE aujourd\'hui qui ressemblent a un article de reference. Tu ne donnes que des articles ' +
  'trouves dans tes resultats de recherche, avec l\'URL exacte de leur fiche produit, jamais une URL devinee.';
function rechercheGemini_(produit, pays) {
  var desc = descProduit_(produit);
  var texte = 'Article de reference :\n' + desc + '\n\n' +
    'Trouve entre 8 et 12 articles d\'AUTRES marques qui lui ressemblent le plus (meme type, meme coupe, couleur proche) et ' +
    'qui sont soit nettement moins chers, soit de qualite egale ou superieure pour un prix proche ou inferieur. ' +
    'Cherche d\'abord dans les enseignes qui ont des magasins au Luxembourg (Ville de Luxembourg, Cloche d\'Or, Kirchberg, ' +
    'Belle Etoile, Esch), puis dans les boutiques en ligne qui livrent au Luxembourg (site ' + pays + ' par exemple). ' +
    'Reponds UNIQUEMENT avec un objet JSON : {"articles":[{"marque":"","nom":"","prix":0,"devise":"EUR","url":"","composition":"","pourquoi":""}]} ' +
    'ou url est la fiche produit, composition la matiere si la fiche la donne, pourquoi une phrase.';
  var r = appelIA_({modeles: modelesRecherche_(), systeme: SYS_RECHERCHE, texte: texte, outils: [{type: 'google_search'}], max: 6000});
  var j = jsonLibre_(r.texte) || {};
  var arts = (Array.isArray(j) ? j : j.articles || []).map(function (a) {
    return cand_({titre: [a.marque, a.nom].filter(Boolean).join(' '), marque: a.marque, url: a.url, prix: a.prix,
      devise: a.devise, composition: a.composition, origine: 'ia', raisonIa: a.pourquoi});
  }).filter(function (c) { return c.url && c.titre; });
  return {articles: arts, note: ''};
}

// 03/12 : « 714 HKD » (calvinklein.com.hk trouve par Lens). Boutiques hors d'Europe ecartees (sauf photo exacte :
// elles aident a reconnaitre la marque) ; prix restant dans une autre devise -> euros approximatifs (affiches « ~ »).
var HORS_EUROPE = /\.(com\.hk|hk|jp|co\.jp|cn|com\.cn|kr|co\.kr|tw|com\.tw|sg|com\.sg|my|com\.my|ph|th|vn|id|co\.id|in|co\.in|au|com\.au|nz|co\.nz|ca|us|mx|com\.mx|br|com\.br|ar|com\.ar|cl|co|com\.co|za|co\.za|ae|sa|il|co\.il|tr|com\.tr|ru|ua|kz)$/i;
function horsEurope_(c) { return !c.exact && HORS_EUROPE.test(hote_(c.url)); }
var TAUX_EUR = {USD: 0.92, GBP: 1.17, CHF: 1.05, SEK: 0.087, DKK: 0.134, NOK: 0.085, PLN: 0.23, CZK: 0.04, HUF: 0.0025,
  RON: 0.2, HKD: 0.118, JPY: 0.0062, CNY: 0.13, CAD: 0.67, AUD: 0.6, KRW: 0.00068, SGD: 0.69, AED: 0.25, TRY: 0.027};
function enEuros_(c) {
  var d = String(c.devise || 'EUR').toUpperCase();
  if (!(c.prix > 0) || d === 'EUR') return c;
  if (!TAUX_EUR[d]) { c.prix = 0; c.devise = 'EUR'; return c; } // devise inconnue : prix inutilisable
  c.prixOrigine = c.prix + ' ' + d;
  c.prix = Math.round(c.prix * TAUX_EUR[d] * 100) / 100;
  c.devise = 'EUR';
  c.prixVerifie = false; // converti : approximatif
  return c;
}
function cand_(o) {
  var s = function (v, n) { return String(v == null ? '' : v).trim().slice(0, n); };
  var prix = Number(o.prix);
  return enEuros_({
    titre: s(o.titre, 160), marque: s(o.marque, 60), marchand: s(o.marchand, 60),
    url: urlPropre_(o.url) || '', image: urlPropre_(o.image) || '',
    prix: prix > 0 ? Math.round(prix * 100) / 100 : 0, devise: s(o.devise || 'EUR', 3).toUpperCase().replace('€', 'EUR'),
    prixVerifie: !!o.prixVerifie, origine: o.origine, composition: s(o.composition, 160),
    raisonIa: s(o.raisonIa, 200), note: s(o.note, 40), avis: s(o.avis, 40), enStock: o.enStock !== false
  });
}
// Cle d'un lien pour reperer les doublons. Bug du 02/12 : on coupait tout apres le « ? », or tous les
// liens Google Shopping sont « google.com/search?... » -> 90 articles reduits a 1. On garde la requete,
// sans les parametres de suivi publicitaire.
function cleUrl_(u) {
  u = String(u || '').split('#')[0];
  var i = u.indexOf('?');
  if (i < 0) return u.replace(/\/$/, '');
  var garde = u.slice(i + 1).split('&').filter(function (p) {
    return p && !/^(utm_[a-z]+|srsltid|gclid|gbraid|wbraid|fbclid|_ga|mc_[a-z]+|ref|referrer)=/i.test(p);
  });
  return u.slice(0, i).replace(/\/$/, '') + (garde.length ? '?' + garde.join('&') : '');
}
// 03/12 : Lens (24) + Lens photo exacte (19) remplissaient les 28 places du classement : Shopping n'etait
// jamais note et la moitie des pages exactes (ou peut etre l'original) etait coupee. Ordre : pages montrant
// la meme photo d'abord (12 max), puis Lens et Shopping en alternance, assouplis en dernier.
var EXACTS_MAX = 34; // toutes : l'original peut etre n'importe laquelle (demande du user 03/12 : il doit TOUJOURS ressortir)
function ordonne_(cands) {
  var exacts = [], files = {lens: [], shopping: [], autre: []}, assouplis = [];
  cands.forEach(function (c) {
    if (c.exact || c.marqueCible) exacts.push(c);
    else if (c.assoupli) assouplis.push(c);
    else (files[c.origine] || files.autre).push(c);
  });
  var out = exacts.slice(0, EXACTS_MAX), ordre = ['lens', 'shopping', 'autre'];
  while (ordre.some(function (k) { return files[k].length; })) ordre.forEach(function (k) { if (files[k].length) out.push(files[k].shift()); });
  return out.concat(assouplis.sort(function (a, b) { return a.assoupli - b.assoupli; }), exacts.slice(EXACTS_MAX));
}
// 03/12 : relais Brave (pages web) : articles de l'autre genre et pages de categorie retires avant le classement
var MOTS_FEMME = /\b(femme|femmes|women|womens|woman|dame|dames|damen|fille|filles|girl|girls)\b/;
var MOTS_HOMME = /\b(homme|hommes|men|mens|man|herren|garcon|garcons|boy|boys)\b/;
var MOTS_ENFANT = /\b(enfant|enfants|kid|kids|bebe|junior|fille|filles|garcon|garcons|girl|girls|boy|boys)\b/;
function mauvaisGenre_(c, produit) {
  if (c.exact) return false; // meme photo : jamais ecartee sur le genre
  var t = norm_(c.titre) + ' ' + norm_(String(c.url || '').replace(/[\/\-_.?=&]+/g, ' '));
  if (produit.genre === 'homme') return MOTS_FEMME.test(t) && !MOTS_HOMME.test(t) || MOTS_ENFANT.test(t);
  if (produit.genre === 'femme') return MOTS_HOMME.test(t) && !MOTS_FEMME.test(t) || MOTS_ENFANT.test(t);
  return false;
}
var TITRE_LISTE = /\b(page \d+|collections?|nouvelle collection|outlet|braderie|soldes|selection|boutique de mode|tous les|toutes les|pulls|polos|chemises|robes|pantalons|vestes|manteaux|jupes|sweats|cardigans|blousons|t shirts|tee shirts|chemisiers|tops)\b/;
var URL_LISTE = /\/(collections?|categor(y|ies|ie)|c|rayon|catalogue|shop-by)\/[^\/?]*\/?(\?|$)/i;
// 03/12 : pages de resultats des places de marche (eBay « Golf wang dans t-shirts pour homme » sortait « original »)
var URL_MARCHE_LISTE = /\/\/([a-z]+\.)?ebay\.[a-z.]+\/(b|sch|str|e)\/|\/\/([a-z]+\.)?vinted\.[a-z.]+\/(catalog|brand|member)|\/\/([a-z]+\.)?amazon\.[a-z.]+\/(s|stores)([\/?]|$)|\/\/([a-z]+\.)?vestiairecollective\.[a-z.]+\/(?![^?#]*\.shtml)|\/\/(www\.)?zalando\.[a-z.]+\/(?![^?#]*\.html)/i;
function pageCategorie_(c) {
  if (!c.exact && URL_MARCHE_LISTE.test(String(c.url || ''))) return true;
  if (c.origine !== 'brave' || c.prix > 0 || c.exact) return false; // Shopping et Lens : fiches produit
  if (URL_PRODUIT.test(c.url)) return false;
  return TITRE_LISTE.test(norm_(c.titre)) || URL_LISTE.test(c.url) || /^https?:\/\/[^\/]+\/?$/.test(c.url);
}
function dedoublonne_(cands, produit) {
  var vus = {}, out = [], hoteDepart = hote_(produit.url);
  cands.forEach(function (c) {
    if (hoteDepart && hote_(c.url) === hoteDepart && produit.url && c.url.split('?')[0] === produit.url.split('?')[0]) return;
    var k1 = cleUrl_(c.url), k2 = norm_(c.marchand || hote_(c.url)) + '|' + norm_(c.titre).slice(0, 50);
    var deja = vus[k1] || vus[k2];
    if (deja) { // doublon : on garde ce qu'il apporte (photo exacte, prix, vignette)
      if (c.exact) deja.exact = true;
      if (!(deja.prix > 0) && c.prix > 0) { deja.prix = c.prix; deja.devise = c.devise; deja.prixVerifie = deja.prixVerifie || c.prixVerifie; }
      if (!deja.image && c.image) deja.image = c.image;
      return;
    }
    vus[k1] = vus[k2] = c;
    out.push(c);
  });
  return out;
}

// Ouvre les pages des candidats sans prix sur ou proposes par l'IA : lien mort -> ecarte (IA), prix et
// image lus dans les donnees structurees de la page quand elle se laisse lire.
function aVerifier_(c) { return c.origine === 'ia' || (!c.prixVerifie && c.origine !== 'shopping'); }
function verifierPages_(cands, filtre, max) {
  var aVerifier = [];
  cands.forEach(function (c, i) {
    if ((filtre || aVerifier_)(c)) aVerifier.push(i);
  });
  aVerifier = aVerifier.slice(0, max || VERIF_MAX);
  var reps = fetchTous_(aVerifier.map(function (i) { return cands[i].url; }));
  // 03/12 : les serveurs de Google sont aux Etats-Unis -> les boutiques Shopify (Izac) affichent leurs prix en
  // dollars. Page lue dans une autre devise que l'euro : relue en demandant la France et l'euro.
  var autres = [];
  aVerifier.forEach(function (i, k) {
    var r = reps[k];
    if (r && r.code < 400 && r.html) { var d = infosPage_(r.html).devise; if (d && d !== 'EUR') autres.push(k); }
  });
  if (autres.length) {
    var eur = fetchTous_(autres.map(function (k) {
      var u = cands[aVerifier[k]].url;
      return u + (u.indexOf('?') >= 0 ? '&' : '?') + 'currency=EUR&country=FR';
    }), {'Cookie': 'localization=FR; cart_currency=EUR'});
    autres.forEach(function (k, j) { if (eur[j] && eur[j].code < 400 && eur[j].html && infosPage_(eur[j].html).devise === 'EUR') reps[k] = eur[j]; });
  }
  var morts = {};
  aVerifier.forEach(function (i, k) {
    var c = cands[i], r = reps[k];
    if (!r) { c.lienVerifie = false; c.pageBloquee = true; return; }
    if (r.code === 404 || r.code === 410 || r.code === -1) { if (c.origine === 'ia') morts[i] = true; else c.lienVerifie = false; return; }
    if (r.code >= 400) { c.lienVerifie = false; c.pageBloquee = true; return; } // site ferme aux robots : on garde, non verifie
    c.lienVerifie = true;
    var inf = infosPage_(r.html);
    if (inf.produit) c.pageProduit = true;
    // un prix en euros deja connu n'est pas remplace par un prix en dollars (page vue depuis les Etats-Unis)
    var dollars = inf.devise && inf.devise !== 'EUR' && c.prix > 0 && (c.devise || 'EUR') === 'EUR';
    if (inf.prix > 0 && !dollars) { c.prix = inf.prix; c.devise = inf.devise || c.devise; c.prixVerifie = true; enEuros_(c); }
    if (!c.image && inf.image) c.image = inf.image;
    if (!c.marque && inf.marque) c.marque = inf.marque;
    if (!c.composition && inf.matiere) c.composition = inf.matiere;
    if (!c.composition) { var m = compositionTexte_(inf.texte); if (m) c.composition = m; }
    if (inf.rupture) c.enStock = false;
  });
  var gardes = cands.filter(function (c, i) { return !morts[i]; });
  return {candidats: gardes, ecartes: Object.keys(morts).length};
}
function fetchTous_(urls, entetes) {
  if (!urls.length) return [];
  // 04/12 : sites lents ecartes (reponse null = page non verifiee, carte gardee)
  var lents = urls.map(hoteLent_);
  if (lents.some(Boolean)) {
    var vites = urls.filter(function (u, i) { return !lents[i]; });
    var rv = fetchTous_(vites, entetes), k = 0;
    return urls.map(function (u, i) { return lents[i] ? null : rv[k++]; });
  }
  var req = urls.map(function (u) {
    var h = {'User-Agent': UA, 'Accept-Language': 'fr-FR,fr;q=0.9,en;q=0.6'};
    Object.keys(entetes || {}).forEach(function (k) { h[k] = entetes[k]; });
    return {url: u, muteHttpExceptions: true, followRedirects: true, headers: h};
  });
  var lit = function (rep) {
    var code = rep.getResponseCode();
    return {code: code, html: code < 400 ? String(rep.getContentText() || '').slice(0, 600000) : ''};
  };
  // une adresse introuvable fait echouer tout le lot. 04/12 (lenteur) : avant, les pages repartaient une par une
  // (jusqu'a 40 s) ; maintenant le lot est coupe en deux, chaque moitie en parallele, jusqu'a isoler l'adresse fautive
  var t0 = Date.now();
  var lot = function (qs) {
    if (!qs.length) return [];
    if (Date.now() - t0 > 40000) return qs.map(function () { return null; });
    var tl = Date.now();
    try { return UrlFetchApp.fetchAll(qs).map(lit); } catch (err) {
      if (qs.length === 1) { if (Date.now() - tl > LENT_MS) noteLent_(qs[0].url); return [{code: -1, html: ''}]; }
      // echec apres une longue attente (site qui ne repond pas, pas une adresse introuvable) : recouper le lot
      // ferait attendre encore autant a chaque moitie -> pages non verifiees
      if (Date.now() - tl > LENT_MS) return qs.map(function () { return null; });
      var m = Math.ceil(qs.length / 2);
      return lot(qs.slice(0, m)).concat(lot(qs.slice(m)));
    }
  };
  return lot(req);
}

// 03/12 : une meme photo reprise par 9 sites donnait 9 tuiles « original » identiques. Les pages a photo exacte
// et les originaux de meme titre (lettres latines, sans numeros) n'en font qu'un ; 3 originaux au plus.
var ORIGINAUX_MAX = 3;
// 03/12 : sans photo exacte, trois polos Izac differents (« Derby », « Calix », « Roni ») sortaient « original ».
// Mots propres au titre (hors description de la reference) : deux modeles distincts -> on ne devine pas.
function motsModele_(titre, produit) {
  var commun = norm_([produit.nom, produit.requete, produit.requete2, produit.categorie, produit.couleur, produit.coupe,
    produit.genre, produit.marque, produit.marqueProbable].join(' ')).split(/[^a-z0-9]+/);
  var vide = ' pour avec les des une sur dans the and for men women homme femme mixte manches longues courtes coton laine taille ' +
    'bleu marine noir blanc gris beige rouge vert rose marron col shop boutique store officiel official site new ';
  return norm_(titre).split(/[^a-z0-9]+/).filter(function (m) {
    return m.length >= 3 && !/^\d+$/.test(m) && commun.indexOf(m) < 0 && vide.indexOf(' ' + m + ' ') < 0;
  });
}
function unSeulOriginal_(res, produit) {
  var origs = res.filter(function (o) { return o.original && !o.exact; });
  if (origs.length < 2) return res;
  var ancres = res.filter(function (o) { return o.original && o.exact; }).map(function (o) { return motsModele_(o.titre, produit); });
  var groupes = [];
  origs.forEach(function (o) {
    var m = motsModele_(o.titre, produit), g = null;
    groupes.forEach(function (x) { if (!g && (!m.length || !x.mots.length || m.some(function (w) { return x.mots.indexOf(w) >= 0; }))) g = x; });
    if (!g) groupes.push(g = {mots: [], membres: []});
    g.mots = g.mots.concat(m);
    g.membres.push(o);
  });
  if (groupes.length < 2) return res;
  groupes.forEach(function (g) {
    var ancre = ancres.some(function (a) { return a.some(function (w) { return g.mots.indexOf(w) >= 0; }); });
    if (!ancre) g.membres.forEach(function (o) { o.original = false; o.memeMarque = true; o.similarite = Math.min(o.similarite, 9); });
  });
  return res;
}
// 03/12 : « Tricot/pull GOLF WANG IvoryxRed » (eBay) juge « meme article » sur son seul titre, sans rapport a part
// la marque. Sans photo exacte, un original doit etre confirme en comparant sa photo a celle du user ; pas de photo,
// photo illisible ou IA muette -> simple article de la marque (on ne devine pas).
var PHOTO_REF_ = null;
var PRECISION_ = '';   // exigence « Affiner » de la recherche en cours
var SCHEMA_MEMES = {type: 'object', properties: {memes: {type: 'array', items: {type: 'object', properties: {
  i: {type: 'integer', description: 'Numero du candidat'},
  meme: {type: 'boolean', description: 'true seulement si c\'est exactement le meme modele que la reference'}}, required: ['i', 'meme']}}},
  required: ['memes']};
// 03/12 : un pull torsade MARRON (« Pull torsade homme », La Redoute) note « assez proche » d'un pull blanc : le
// classement ne voit que les titres. Les vignettes des articles gardes sont comparees a la photo du user par
// Gemini (un appel, VISUEL_MAX images) : ressemblance visuelle ; autre couleur -> 4 au plus ; autre type -> ecarte.
var VISUEL_MAX = 20;
var PHASE1_MIN = 4;                     // 1re phase montree seulement avec 4 articles au moins
var CLASSEMENT_LOT = 16;                // candidats par appel de classement (appels en parallele)
var SCHEMA_VISUEL = {type: 'object', properties: {notes: {type: 'array', items: {type: 'object', properties: {
  i: {type: 'integer', description: 'Numero du candidat'},
  similarite: {type: 'integer', description: '0 a 10 : ressemblance visuelle avec la reference (forme, col, maille, details, couleurs)'},
  couleurProche: {type: 'boolean', description: 'false si la couleur dominante est nettement differente (marron ou noir pour un blanc casse)'},
  memeType: {type: 'boolean', description: 'false si ce n\'est pas le meme type de vetement (pantalon pour un pull...)'},
  memeModele: {type: 'boolean', description: 'true SEULEMENT si c\'est exactement le meme modele que la reference'},
  // 04/12 (echarpe au grand logo BOSS : des echarpes Dsquared2, Ami, Y-3 ou unies notees 6 a 9)
  logo: {type: 'string', enum: ['sansObjet', 'meme', 'autre', 'aucun'], description: 'sansObjet si la reference n\'a pas de logo ou de texte bien visible ; sinon : meme (meme logo ou texte), autre (logo ou texte d\'une autre marque), aucun (candidat sans logo ni texte)'}},
  required: ['i', 'similarite', 'couleurProche', 'memeType', 'memeModele', 'logo']}}}, required: ['notes']};
function imagesBase64_(urls, maxOctets) {
  var reps = [];
  try {
    reps = UrlFetchApp.fetchAll(urls.map(function (u) { return {url: u, muteHttpExceptions: true, followRedirects: true, headers: {'User-Agent': UA_BUREAU}}; }));
  } catch (e) { return urls.map(function () { return null; }); }
  return reps.map(function (r) {
    try {
      var b = r.getResponseCode() === 200 ? r.getBlob() : null, type = b ? String(b.getContentType() || '').split(';')[0] : '';
      if (!b || !/^image\/(jpeg|png|webp)$/.test(type)) return null;
      var bytes = b.getBytes();
      if (!bytes.length || bytes.length > (maxOctets || 3000000)) return null;
      return {data: Utilities.base64Encode(bytes), type: type};
    } catch (e) { return null; }
  });
}
function photoRef_() {
  try { return photoPropre_(PHOTO_REF_); } catch (e) { return null; }
}
// 03/12 (temps de reponse) : preparee AVANT le classement (candidats dans l'ordre de la recolte, sauf photos
// exactes) et envoyee en meme temps que lui ; memeModele sert aussi a confirmer l'original (plus d'appel a part)
function preparerVisuel_(cands, produit) {
  var ref = photoRef_();
  if (!ref) return null;
  // 03/12 (lenteur : 2e appel « originaux » de 18 a 93 s apres le classement) : les candidats de la marque passent
  // en premier dans cette comparaison faite EN MEME TEMPS que le classement -> l'original est deja juge
  var marque = produit ? produit.marque || produit.marqueProbable || '' : '';
  var deMarque = function (c) {
    return !!marque && (c.marqueCible || memeMarque_(marque, [c.titre, c.marque, c.marchand, hote_(c.url)].join(' ')));
  };
  var idx = [], ok = function (c) { return !c.exact && urlPropre_(c.image); };
  cands.forEach(function (c, i) { if (ok(c) && deMarque(c) && idx.length < VISUEL_MAX) idx.push(i); });
  cands.forEach(function (c, i) { if (ok(c) && !deMarque(c) && idx.length < VISUEL_MAX) idx.push(i); });
  idx.sort(function (a, b) { return a - b; });
  if (!idx.length) return null;
  var t = Date.now(), ims = imagesBase64_(idx.map(function (i) { return cands[i].image; }), 1500000), vus = [], imgs = [];
  ims.forEach(function (im, k) { if (im) { vus.push(idx[k]); imgs.push(im); } });
  chrono_('vignettes', t);
  if (!imgs.length) return null;
  return {vus: vus, appel: {modeles: GEMINI_MODELES, images: [ref].concat(imgs), schema: SCHEMA_VISUEL, max: 3000,
    systeme: 'Tu compares des photos de vetements avec un oeil d\'acheteur mode exigeant.',
    texte: 'Image 1 : le vetement de reference (s\'il y a une personne, regarde seulement ce vetement). Images suivantes : ' +
      'les candidats numerotes de 0 a ' + (imgs.length - 1) + ', dans l\'ordre. Note chaque candidat : ressemblance visuelle ' +
      'avec la reference (forme, col, maille, rayures, details), couleur proche ou non, meme type de vetement ou non, ' +
      'et memeModele = true SEULEMENT si c\'est exactement le meme modele (memes couleurs, motifs, rayures, col, maille, logos). ' +
      'Si la reference porte un logo ou un texte de marque bien visible (grand logo, inscription), dis pour chaque candidat ' +
      's\'il porte le meme, celui d\'une autre marque, ou aucun.' +
      (PRECISION_ ? ' EXIGENCE DE L\'UTILISATEUR : « ' + PRECISION_ + ' » : un candidat qui ne la respecte pas a une ressemblance de 3 au plus.' : '')}};
}
// notes visuelles -> res (meme ordre que cands) ; rend {indice de res: memeModele} pour la confirmation de l'original
function appliquerVisuel_(res, prep, json) {
  var memes = {}, vu = 0;
  ((json || {}).notes || []).forEach(function (n) {
    var i = n && prep.vus[n.i], o = res[i];
    if (!o || n.similarite == null) return;
    vu++;
    var sim = borne_(n.similarite, 0, 10);
    if (n.couleurProche === false) sim = Math.min(sim, 4);
    // 04/12 (demande du user) : reference au logo bien visible -> un autre logo ne ressemble pas, un article uni a peine
    if (n.logo === 'autre') sim = Math.min(sim, 3);
    if (n.logo === 'aucun') sim = Math.min(sim, 5);
    // 03/12 : le polo Izac de la page officielle (trouve par Lens) rejete : « exactement le meme modele » est trop dur
    // a juger sur une petite vignette (packshot contre photo portee). Confirme aussi par une forte ressemblance,
    // un peu moins forte sur le site meme de la marque.
    var siteMarque = memeMarque_(o.marque, hote_(o.url).replace(/^www\./, '').split('.')[0]);
    memes[i] = n.memeModele === true || sim >= 8 || (siteMarque && sim >= 7);
    if (o.original) return; // l'original est confirme a part
    // annonce de la marque cachee sur son titre (Vestiaire « Polo IZAC Bleu ») mais tres ressemblante en photo : revient
    if (o.horsSujet === 'marque' && sim >= 8) { o.garder = true; delete o.horsSujet; }
    if (!o.garder) return;  // deja ecarte par le classement
    o.similarite = sim;
    o.simVisuelle = true;
    if (n.memeType === false) { o.garder = false; o.horsSujet = 'type'; }
  });
  DIAG_.push({photosComparees: vu + '/' + prep.vus.length});
  return memes;
}
function comparerPhotos_(res) { // seul (banc) : preparation + appel + application
  var prep = preparerVisuel_(res);
  if (!prep) return {};
  var r = appelsIA_([prep.appel])[0];
  return r.erreur ? {} : appliquerVisuel_(res, prep, r.json);
}
function confirmerOriginaux_(res, memes) {
  var ref = photoRef_();
  if (!ref) return; // recherche sans photo : rien a comparer
  var a = res.filter(function (o) { return o.original && !o.exact; });
  if (!a.length) return;
  var t = Date.now(), imgs = [], vus = [], ok = {};
  memes = memes || {};
  a.forEach(function (o) { if (memes[res.indexOf(o)] === true) ok[res.indexOf(o)] = true; });
  // deja jugees avec les autres photos : pas de 2e appel
  var avecImage = a.filter(function (o) { return urlPropre_(o.image) && memes[res.indexOf(o)] === undefined; }).slice(0, 4);
  imagesBase64_(avecImage.map(function (o) { return o.image; })).forEach(function (im, k) {
    if (im) { vus.push(avecImage[k]); imgs.push(im); }
  });
  // 03/12 : rare desormais (deja juge avec les autres photos) ; jamais apres 2 min d'execution (93 s vus sur 3.6-flash)
  if (imgs.length && Date.now() - DEBUT_ < 120000) {
    try {
      var r = appelIA_({modeles: GEMINI_MODELES, images: [ref].concat(imgs), schema: SCHEMA_MEMES,
        max: 400, systeme: 'Tu compares des photos de vetements avec attention.',
        texte: 'Image 1 : le vetement de reference. Images suivantes : les candidats numerotes de 0 a ' + (imgs.length - 1) + ', dans l\'ordre. ' +
          'Pour chaque candidat, meme = true SEULEMENT si c\'est exactement le meme modele que la reference : memes couleurs, ' +
          'memes motifs et rayures, meme col, meme maille, memes logos. Une couleur, un motif ou un detail different -> false.'});
      ((r.json || {}).memes || []).forEach(function (x) { if (x && x.meme === true && vus[x.i]) ok[res.indexOf(vus[x.i])] = true; });
    } catch (e) {}
  }
  a.forEach(function (o) {
    if (ok[res.indexOf(o)]) return;
    // lookbook du site meme de la marque sans photo lisible : garde (sa photo arrive avec la verification des pages)
    if (memeMarque_(o.marque, hote_(o.url).replace(/^www\./, '').split('.')[0]) && !urlPropre_(o.image)) return;
    o.original = false;
    o.similarite = 7;
    o.memeMarque = true;
    if (o.marqueCible) { o.horsSujet = 'marque'; o.garder = false; }
  });
  chrono_('originaux', t);
  DIAG_.push({originauxConfirmes: Object.keys(ok).length + '/' + a.length});
}
function sansDoublons_(res, produit) {
  var vus = {};
  if (produit) res = unSeulOriginal_(res, produit);
  res = res.filter(function (o) {
    if (!o.exact && !o.original) return true;
    // 02/12 : photo de presse (Angelina Jolie) reprise par 3 sites sans prix, titres differents -> meme tuile ;
    // une page a photo exacte sans prix montre la meme image : une seule par marque
    var k = o.exact && !(o.prix > 0) ? 'photo|' + normMarque_(o.marque) : normMarque_(o.marque) + '|' + normMarque_(String(o.titre || '').replace(/[0-9]/g, '').replace(/^hot\W*/i, '')).slice(0, 25);
    if (vus[k]) return false;
    vus[k] = true;
    return true;
  });
  // 04/12 (meme echarpe BOSS en original ET en dupe) : au-dela de 3, un original de plus n'est plus rabattu dans les
  // dupes (c'est le meme article) mais retire ; ceux qui ont un prix passent en premier
  var origs = res.filter(function (o) { return o.original; });
  var gardes = origs.filter(function (o) { return o.prix > 0; }).concat(origs.filter(function (o) { return !(o.prix > 0); })).slice(0, ORIGINAUX_MAX);
  return res.filter(function (o) { return !o.original || gardes.indexOf(o) >= 0; });
}
function normMarque_(m) { return String(m || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]/g, ''); }
function memeMarque_(ref, cand) {
  var a = normMarque_(ref), b = normMarque_(cand);
  return a.length >= 3 && b.length >= 3 && (a.indexOf(b) >= 0 || b.indexOf(a) >= 0);
}
function economie_(o, produit) {
  delete o.economie; delete o.economiePct;
  if (produit.prix > 0 && o.prix > 0 && o.devise === produit.devise) {
    o.economie = Math.round((produit.prix - o.prix) * 100) / 100;
    o.economiePct = Math.round(100 * (produit.prix - o.prix) / produit.prix);
  }
}
function aVerifierApres_(c) { return (c.garder || c.presse) && !c.prixVerifie && c.origine !== 'shopping' && c.lienVerifie === undefined; }
// 02/12 (demande du user) : une page jugee « presse » par Gemini reste cachee seulement si sa page, lue, ne montre
// ni prix ni fiche produit ; page illisible ou boutique reconnue -> elle revient (ne jamais perdre une vraie boutique)
var URL_PRODUIT = /\/(products?|produits?|p|dp|item|items|artikel|article-detail|shop|boutique|tienda|negozio|catalog)\/|[?&](sku|pid|product_id|variant)=|-p-?\d{4,}|\/p\d{5,}/i;
function reprendPresse_(c) {
  if (!c.presse || c.lienVerifie === undefined) return;
  // 02/12 : tovima.gr (article grec) illisible revenait -> page illisible : revient seulement si l'URL est une fiche produit
  if (c.prix > 0 || c.pageProduit || (!c.lienVerifie && URL_PRODUIT.test(String(c.url || '')))) {
    c.presse = false; c.garder = true;
    if (c.presseOriginal) { c.original = true; c.similarite = 10; }
  }
  delete c.presseOriginal;
}
// 04/12 (prix manquants : un lot de 12 pages coupe a 6 min par un seul site muet) : l'app envoie 2 pages par
// appel, plusieurs appels en parallele, et abandonne celui qui traine ; chaque morceau ecrit ses cartes seulement.
function verifierMorceau_(id, urls) {
  CHRONO_ = {};
  var t = Date.now(), db = loadDb(), rec = db.recherches.filter(function (x) { return x.id === id; })[0];
  if (!rec) throw new Error('recherche introuvable');
  var voulues = {};
  urls.slice(0, 4).forEach(function (u) { voulues[u] = true; });
  var cibles = rec.resultats.filter(function (c) { return voulues[c.url] && aVerifierApres_(c); });
  var aOuvrir = cibles.map(function (c) { return c.url; }).filter(function (u) { return !hoteLent_(u); });
  marqueOuverture_(aOuvrir, true);
  verifierPages_(cibles, function () { return true; }, cibles.length);
  marqueOuverture_(aOuvrir, false);
  cibles.forEach(function (c) { if (c.lienVerifie === undefined) c.lienVerifie = false; reprendPresse_(c); economie_(c, rec.produit); });
  console.log('[sosie] VERIF ' + id + ' ' + JSON.stringify(cibles.map(function (c) {
    return [hote_(c.url), c.lienVerifie ? 'lu' : c.pageBloquee ? 'bloque' : 'echec', c.prixVerifie ? c.prix : 0];
  })));
  var parUrl = {};
  cibles.forEach(function (c) { parUrl[c.url] = c; });
  avecDb_(function (d) {
    d.recherches.forEach(function (x) {
      if (x.id !== id) return;
      x.resultats = x.resultats.map(function (c) { return parUrl[c.url] && c.lienVerifie === undefined ? parUrl[c.url] : c; });
      x.verifiees = (x.verifiees || 0) + cibles.length;
    });
  });
  chrono_('verifLot', t);
  return {id: id, maj: cibles, ms: Date.now() - t};
}
// fin de la verification par morceaux : pages presse non ouvertes montrees, recherche marquee verifiee
// 04/12 (accord du user, « quitte a limiter le nombre de resultats ») : apres la verification, les meilleures cartes
// toujours sans prix (site qui bloque, page sans prix lisible) : prix cherche dans l'extrait Brave de leur page,
// 1 requete par carte, PRIX_BRAVE_MAX au plus. Les cartes restees sans prix sont cachees comme avant.
var PRIX_BRAVE_MAX = 4;
var RUPTURE_TXT = /[ée]puis[ée]|rupture de stock|n.est plus disponible|plus en stock|out of stock|sold out|ausverkauft|OutOfStock|SoldOut/i;
function motsTitre_(t) {
  return String(t || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .split(/[^a-z0-9]+/).filter(function (m) { return m.length >= 3; });
}
function prixParBrave_(rec) {
  var b = braveDispo_();
  if (!b.cle) return {};
  var cartes = rec.resultats.filter(function (c) {
    return c.garder && !(c.prix > 0) && c.lienVerifie !== undefined && c.url && hote_(c.url);
  }).sort(function (a, c) { return (c.original ? 1 : 0) - (a.original ? 1 : 0) || (c.similarite || 0) - (a.similarite || 0); })
    .slice(0, Math.min(PRIX_BRAVE_MAX, Math.max(0, b.reste)));
  if (!cartes.length) return {};
  var t = Date.now();
  var reps = braveLot_(b.cle, cartes.map(function (c) {
    return motsTitre_(c.titre).slice(0, 8).join(' ') + ' site:' + hote_(c.url);
  }), (rec.produit || {}).pays);
  var trouves = {}, journal = [];
  cartes.forEach(function (c, k) {
    var r = reps[k] || {}, mots = motsTitre_(c.titre), prix = 0, epuise = false;
    ((((r.o || {}).web || {}).results) || []).some(function (x) {
      if (hote_(x.url) !== hote_(c.url)) return false;
      var meme = cleUrl_(x.url) === cleUrl_(c.url);
      if (!meme) { // autre page du meme site : seulement si son titre reprend celui de la carte
        var mx = motsTitre_(String(x.title || '').replace(/<[^>]+>/g, ''));
        var communs = mots.filter(function (m) { return mx.indexOf(m) >= 0; }).length;
        if (!mots.length || communs / mots.length < 0.6) return false;
      }
      var pr = (x.product || {}).price || ((x.product_cluster || [])[0] || {}).price;
      var txt = [x.description].concat(x.extra_snippets || []).join(' | ');
      // 04/12 (demande du user : article epuise chez Asos montre « prix ? ») : l'extrait dit aussi s'il est epuise
      if (RUPTURE_TXT.test(txt + ' ' + ((x.product || {}).availability || ''))) epuise = true;
      prix = prixTexte_(pr) || prixDansTexte_(txt);
      return prix > 0;
    });
    journal.push([hote_(c.url), prix].concat(epuise ? ['epuise'] : []));
    if (prix > 0 || epuise) trouves[c.url] = {prix: prix, epuise: epuise};
  });
  chrono_('prixBrave', t);
  console.log('[sosie] PRIXBRAVE ' + rec.id + ' ' + JSON.stringify(journal));
  return trouves;
}
function verifierFin_(id) {
  var rec = null, avant = loadDb().recherches.filter(function (x) { return x.id === id; })[0], prixB = {};
  var cacheF = CacheService.getScriptCache();
  if (avant && !avant.verifie && !cacheF.get('finB_' + id)) {
    cacheF.put('finB_' + id, '1', 3600); // app et arriere-plan : Brave une seule fois
    try { prixB = prixParBrave_(avant); } catch (e) { prixB = {}; }
  }
  avecDb_(function (d) {
    d.recherches.forEach(function (x) {
      if (x.id !== id) return;
      x.resultats.forEach(function (c) {
        var b = prixB[c.url];
        if (!b) return;
        if (b.prix > 0 && !(c.prix > 0)) { c.prix = b.prix; c.devise = 'EUR'; c.prixExtrait = true; economie_(c, x.produit); }
        if (b.epuise) c.enStock = false;
      });
      x.resultats.forEach(function (c) { if (c.presse && c.lienVerifie === undefined) { c.lienVerifie = false; c.pageBloquee = true; reprendPresse_(c); } });
      x.verifie = true;
      x.aVerifier = 0;
      rec = x;
    });
  });
  if (!rec) throw new Error('recherche introuvable');
  return rec;
}
function verifierRecherche_(id) {
  CHRONO_ = {};
  var t = Date.now(), db = loadDb(), rec = db.recherches.filter(function (x) { return x.id === id; })[0];
  if (!rec) throw new Error('recherche introuvable');
  var tries = rec.resultats.filter(aVerifierApres_).sort(function (a, b) { return (b.presse ? 1 : 0) - (a.presse ? 1 : 0) || b.similarite - a.similarite; });
  // 02/12 : Brave ne donne pas toujours de vignette -> les cartes sans photo sont aussi ouvertes (og:image), 30 pages au plus
  // 03/12 : sans prix, une carte ne sert a rien -> toutes les pages sans prix sont ouvertes (40 au plus, en parallele)
  // 03/12 : 40 pages d'un coup depassaient le temps d'Apps Script (verification perdue) -> lots de VERIF_LOT,
  // l'app rappelle tant qu'il en reste
  var cibles = tries.slice(0, Math.min(VERIF_LOT, Math.max(0, VERIF_APRES_MAX - (rec.verifiees || 0))));
  verifierPages_(cibles, function () { return true; }, cibles.length);
  cibles.forEach(function (c) { if (c.lienVerifie === undefined) c.lienVerifie = false; reprendPresse_(c); economie_(c, rec.produit); });
  rec.verifiees = (rec.verifiees || 0) + cibles.length;
  var reste = rec.resultats.filter(aVerifierApres_).length;
  if (reste && cibles.length && rec.verifiees < VERIF_APRES_MAX) {
    rec.aVerifier = reste;
  } else {
    // pages presse non ouvertes : dans le doute, on les montre
    rec.resultats.forEach(function (c) { if (c.presse && c.lienVerifie === undefined) { c.lienVerifie = false; c.pageBloquee = true; reprendPresse_(c); } });
    rec.verifie = true;
    rec.aVerifier = 0;
  }
  rec.chrono = rec.chrono || {};
  rec.chrono.prix = (rec.chrono.prix || 0) + Date.now() - t;
  chrono_('verifLot', t);
  avecDb_(function (d) { d.recherches = d.recherches.map(function (x) { return x.id === id ? rec : x; }); });
  return rec;
}

// ---------------------------------------------------------------------------
// 3. Classement : ressemblance, qualite, prix, magasin au Luxembourg
// ---------------------------------------------------------------------------
var SCHEMA_CLASSEMENT = {
  type: 'object',
  properties: {
    resultats: {type: 'array', items: {
      type: 'object',
      properties: {
        i: {type: 'integer', description: 'Numero du candidat'},
        marque: {type: 'string', description: 'Marque de l\'article (pas le site marchand), vide si inconnue'},
        garder: {type: 'boolean', description: 'false SEULEMENT si c\'est une autre famille d\'article (ex. un pantalon pour un pull, un portefeuille pour un sac), un genre incompatible ou un lot. Une variante proche (avec ou sans manches, autre col, autre longueur) reste true avec une ressemblance plus basse. Le meme article que la reference vendu ailleurs reste true'},
        memeArticle: {type: 'boolean', description: 'true si c\'est exactement le modele de reference (meme marque, meme modele), vendu ici par une autre boutique ou en seconde main'},
        similarite: {type: 'integer', description: '0 a 10 : ressemblance visuelle et de style avec la reference'},
        qualite: {type: 'integer', description: '0 a 10 : qualite probable (matiere, fabrication, reputation de la marque)'},
        qualiteConnue: {type: 'boolean', description: 'true si la composition est connue, false si la note repose sur la marque seule'},
        raison: {type: 'string', description: 'Une phrase de 15 mots au plus : ce qui ressemble, ce qui differe, la qualite'},
        livreLu: {type: 'string', enum: ['oui', 'non', 'inconnu'], description: 'Le site marchand livre-t-il au Grand-Duche de Luxembourg ? oui seulement si tu en es sur, inconnu dans le doute'},
        suspect: {type: 'boolean', description: 'true si la boutique semble frauduleuse : site sans rapport avec la mode (immobilier, informatique...), titre spam (« HOT ! », melange de langues, numero de reference, nom de celebrite), prix de marque irrealiste'},
        liste: {type: 'boolean', description: 'true si la page montre plusieurs articles (categorie, collection, resultats de recherche, soldes, catalogue, agregateur « 135 articles »), false pour la fiche d\'un seul article'},
        presse: {type: 'boolean', description: 'true si la page n\'est pas une boutique mais un article de presse, de blog ou de photos de celebrite (look de star, paparazzi) ; false pour une boutique ou le site de la marque'}
      },
      required: ['i', 'marque', 'garder', 'memeArticle', 'similarite', 'qualite', 'qualiteConnue', 'raison', 'livreLu', 'suspect', 'liste', 'presse']
    }},
    conseil: {type: 'string', description: 'Deux phrases : a quoi juger la qualite de ce type d\'article'}
  },
  required: ['resultats', 'conseil']
};
var SYS_CLASSEMENT = 'Tu es un acheteur mode exigeant. Tu compares des articles candidats a un article de reference. ' +
  'Sois severe sur la ressemblance (meme type, coupe, couleur, details) et honnete sur la qualite : une composition ' +
  'connue compte plus que la reputation d\'une marque. La couleur compte beaucoup : une couleur nettement differente ' +
  '(marron fonce ou gris pour un pull blanc) donne une ressemblance de 4 au plus, un autre genre (femme pour homme) 3 au plus. ' +
  'Mefie-toi des boutiques frauduleuses (site sans rapport avec ' +
  'la mode, titre spam avec un nom de celebrite) : marque-les suspect. Reponds en francais.';

function classer_(produit, recolte, db, o) {
  o = o || {};
  db = db || loadDb();
  var cands = (recolte.candidats || []).slice().sort(function (a, b) { return (a.assoupli || 0) - (b.assoupli || 0); }).slice(0, CANDIDATS_MAX);
  if (!cands.length) { // rien trouve : on l'explique, sans l'enregistrer dans l'historique
    var vide = {id: '', vide: true, date: Utilities.formatDate(new Date(), TZ, "yyyy-MM-dd'T'HH:mm"), produit: produit,
      resultats: [], conseil: '', sources: recolte.sources || [], notes: recolte.notes || [], aVerifier: 0, chrono: CHRONO_,
      version: VERSION, diag: DIAG_};
    journalRecherche_(vide);
    return vide;
  }
  var lignes = cands.map(function (c, i) {
    return (i % CLASSEMENT_LOT) + '. ' + c.titre + ' | site: ' + (c.marchand || hote_(c.url)) + ' | prix: ' + (c.prix ? c.prix + ' ' + c.devise : 'inconnu') +
      (c.composition ? ' | composition: ' + c.composition : '') + (c.note ? ' | ' + c.note : '') +
      (c.raisonIa ? ' | ' + c.raisonIa : '') + (c.exact ? ' | cette page montre EXACTEMENT la meme photo que la reference' : '');
  });
  var tc = Date.now();
  var r;
  // 03/12 (temps de reponse, 12 s) : le classement est coupe en morceaux de CLASSEMENT_LOT candidats, envoyes en
  // meme temps (la duree vient surtout du texte rendu par l'IA) ; numeros locaux a chaque morceau, decales a la fusion
  var morceaux = [];
  for (var m0 = 0; m0 < lignes.length; m0 += CLASSEMENT_LOT) morceaux.push(lignes.slice(m0, m0 + CLASSEMENT_LOT).join('\n'));
  var appels = morceaux.map(function (txt) {
    return {modeles: GEMINI_MODELES, systeme: SYS_CLASSEMENT, schema: SCHEMA_CLASSEMENT, max: 6000,
      texte: 'Article de reference :\n' + descProduit_(produit) + '\n\nCandidats :\n' + txt +
        '\n\nNote chaque candidat (un resultat par numero) et dis si son site livre au Luxembourg.'};
  });
  var prepV = preparerVisuel_(cands, produit);
  if (prepV) appels.push(prepV.appel);
  var sorties = appelsIA_(appels), echecs = [];
  r = {json: {resultats: [], conseil: ''}, modele: ''};
  morceaux.forEach(function (x, k) {
    var o = sorties[k];
    if (o.erreur) { echecs.push(o.erreur.message); return; } // 02/12 : IA surchargee -> articles gardes non notes
    r.json.resultats = r.json.resultats.concat(((o.json || {}).resultats || []).filter(function (x) {
      return x && x.i >= 0 && x.i < CLASSEMENT_LOT;
    }).map(function (x) { x.i += k * CLASSEMENT_LOT; return x; }));
    if (!r.json.conseil) r.json.conseil = (o.json || {}).conseil || '';
    r.modele = r.modele || o.modele;
  });
  if (echecs.length) {
    console.log('[sosie] classement IA en echec : ' + echecs[0]);
    if (!r.modele) r.modele = 'aucun (' + String(echecs[0]).slice(0, 80) + ')';
  }
  var visuel = prepV && sorties[morceaux.length] && !sorties[morceaux.length].erreur ? sorties[morceaux.length].json : null;
  chrono_('classement', tc);
  var notes = {};
  ((r.json || {}).resultats || []).forEach(function (x) { if (x && x.i >= 0 && x.i < cands.length) notes[x.i] = x; });

  var nonNotes = 0;
  var res = cands.map(function (c, i) {
    var n = notes[i] || {};
    var o = JSON.parse(JSON.stringify(c));
    o.marque = String(n.marque || c.marque || '').slice(0, 60);
    // pas de note de l'IA (reponse incomplete) : on garde l'article, ressemblance inconnue (5/10)
    if (n.similarite == null) { nonNotes++; o.nonNote = true; }
    // le modele original vendu ailleurs (02/12, demande du user) : garde et marque, jamais ecarte
    // 03/12 : sans marque de reference (photo seule), l'IA devinait un « original » au hasard (un Fred Perry
    // pour un pull Golf le Fleur) -> original seulement si la marque de reference est connue et identique,
    // ou si Lens a trouve la meme photo exacte sur la page
    var refMarque = produit.marque || produit.marqueProbable || '', siteMarque = hote_(c.url).replace(/^www\./, '').split('.')[0];
    o.original = memeMarque_(refMarque, o.marque || c.marchand) ? !!n.memeArticle ||
      // page du site de la marque trouvee par la recherche ciblee, tres ressemblante (lookbook sans prix)
      (!!c.marqueCible && memeMarque_(refMarque, siteMarque) && n.similarite >= 8) :
      // marque de reference connue ou deduite : une page a photo exacte d'une autre marque (presse) n'est pas l'original
      !refMarque && !!c.exact && ((n.similarite != null && n.garder !== false) ||
      memeMarque_(o.marque, hote_(c.url).replace(/^www\./, '').split('.')[0])); // lookbook du site de la marque, meme sans prix
    if (!o.original && n.memeArticle && n.similarite != null) n.similarite = Math.min(n.similarite, 9);
    // 03/12 : faux sites qui reprennent la photo (« DRIES VAN NOTEN ニット Tyler, The Creator » sur immobiliaresabina.it)
    if (n.suspect) { o.original = false; o.suspect = true; }
    // 02/12 (demande du user) : article de presse / photo de celebrite sans prix ni boutique -> retire
    if (n.presse && !(c.prix > 0) && !memeMarque_(refMarque || o.marque, siteMarque)) { o.presseOriginal = o.original; o.original = false; o.presse = true; n.garder = false; }
    // 02/12 (objectif : similaire et moins cher) : pages de liste/catalogue retirees ; la recherche ciblee sur la
    // marque sert a trouver l'original, ses autres pages (modeles de la marque, chers) ne sont gardees que si quasi identiques
    if (!o.original && (n.liste || (c.marqueCible && !(n.similarite >= 8)))) { o.horsSujet = n.liste ? 'liste' : 'marque'; n.garder = false; }
    o.garder = !n.suspect && (n.garder !== false || o.original);
    o.similarite = o.original ? 10 : n.similarite == null ? 5 : borne_(n.similarite, 0, 10);
    o.qualite = n.qualite == null ? 5 : borne_(n.qualite, 0, 10);
    o.qualiteConnue = !!n.qualiteConnue;
    o.raison = String(n.raison || c.raisonIa || '').slice(0, 220);
    economie_(o, produit);
    return o;
  });

  var memes = visuel ? appliquerVisuel_(res, prepV, visuel) : {};
  confirmerOriginaux_(res, memes);
  res = sansDoublons_(res, produit);
  var luNote = nonNotes ? 'Le classement IA n\'a pas noté ' + nonNotes + ' article(s) sur ' + res.length + ' : gardés avec une ressemblance inconnue (5/10).' : '';
  DIAG_.push({classementIA: (r.modele || '') + ', ' + (res.length - nonNotes) + '/' + res.length + ' notes'});
  try {
    var refPrix = produit.prix > 0 ? produit.prix : 0;
    var ordre = res.filter(function (c) { return c.garder; }).sort(function (a, b) {
      var va = a.similarite + a.qualite - (refPrix && a.prix > refPrix ? 5 : 0), vb = b.similarite + b.qualite - (refPrix && b.prix > refPrix ? 5 : 0);
      return vb - va;
    });
    var tm = Date.now();
    // 04/12 (lenteur) : 1re phase sans les magasins au Luxembourg (4 s) : ils viennent avec la suite
    var nm = o.suite ? '' : magasinsLu_(res, ordre, db) || '';
    luNote = [luNote, nm].filter(Boolean).join(' ');
    chrono_('magasins', tm);
  } catch (err) { luNote = 'Magasins au Luxembourg non vérifiés : ' + err.message; }
  livraisonsLu_(res, notes, db);

  var rec = {
    id: o.id || Utilities.getUuid().slice(0, 8),
    date: Utilities.formatDate(new Date(), TZ, "yyyy-MM-dd'T'HH:mm"),
    produit: produit,
    resultats: res,
    conseil: String((r.json || {}).conseil || '').slice(0, 400),
    sources: recolte.sources || [],
    notes: (recolte.notes || []).concat(luNote ? [luNote] : []),
    aVerifier: res.filter(aVerifierApres_).length,
    chrono: CHRONO_,
    version: VERSION,
    diag: DIAG_
  };
  var tw = Date.now();
  avecDb_(function (d) { // une seule ecriture : recherche + caches enrichis
    ['lu', 'livraison'].forEach(function (k) {
      d[k] = d[k] || {};
      Object.keys(db[k] || {}).forEach(function (e) { d[k][e] = db[k][e]; });
    });
    if (o.suite) rec.suite = true;
    d.recherches = d.recherches.filter(function (x) { return x.id !== rec.id; }); // 2e phase : remplace la 1re
    d.recherches.unshift(rec);
    d.recherches = d.recherches.slice(0, HISTORIQUE_MAX);
  });
  chrono_('drive', tw);
  journalRecherche_(rec);
  return rec;
}

// Enseignes avec un magasin physique au Luxembourg, gardees en cache (oui 6 mois, non 4 mois).
// Sans recherche Google gratuite par Gemini : Google Maps via SerpApi, une requete par enseigne,
// seulement pour les LU_MAPS_MAX enseignes inconnues les mieux placees (quota SerpApi) ; les autres
// se completent au fil des recherches (les grandes enseignes reviennent souvent).
var PLACES_DE_MARCHE = ['zalando', 'about you', 'amazon', 'ebay', 'vinted', 'google', 'aliexpress', 'temu', 'shein',
  'la redoute', 'veepee', 'showroomprive', 'otto', 'bonprix', 'spartoo', 'farfetch', 'yoox', 'mytheresa', 'answear',
  'boohoo', 'asos', 'cdiscount', 'kiabi com', 'miinto'];
function enseigne_(c) {
  if (c.marque) return c.marque;
  return PLACES_DE_MARCHE.indexOf(norm_(c.marchand)) >= 0 ? '' : c.marchand;
}
function magasinsLu_(res, ordre, db) {
  db.lu = db.lu || {};
  var cache = db.lu, maint = Date.now(), note = '';
  var frais = function (e) { return e && maint - e.t < (LU_CACHE_JOURS[e.statut] || 14) * 86400000; };
  var aChercher = [], vus = {};
  (ordre || res).forEach(function (c) {
    if (!c.garder) return;
    var nom = String(enseigne_(c) || '').trim(), k = norm_(nom);
    if (!k || vus[k] || frais(entreeLu_(cache, nom))) return;
    vus[k] = true;
    aChercher.push(nom);
  });
  if (aChercher.length && modelesRecherche_().length) {
    luParGemini_(aChercher.slice(0, 20), cache, maint);
  } else if (aChercher.length) {
    var serp = serpDispo_();
    if (!serp.cle) note = 'Magasins au Luxembourg non vérifiés (pas de clé SerpApi).';
    else {
      var budget = Math.max(0, Math.min(LU_MAPS_MAX, serp.reste >= 0 ? serp.reste - SERP_RESERVE : LU_MAPS_MAX));
      var noms = aChercher.slice(0, budget);
      serpLot_(serp.cle, noms.map(paramsMaps_)).forEach(function (r, i) {
        if (r.erreur) { note = 'Google Maps : ' + r.erreur; return; }
        cache[norm_(noms[i])] = lieuxMaps_(r.o, noms[i], maint);
      });
      consommeSerp_(noms.length);
      var restent = aChercher.length - budget;
      if (restent > 0) note = (note ? note + ' ' : '') + restent + ' enseigne(s) pas encore vérifiée(s) au Luxembourg (elles le seront au fil des recherches).';
    }
  }
  res.forEach(function (c) {
    var a = entreeLu_(cache, c.marque), b = entreeLu_(cache, c.marchand);
    var e = (a && a.statut === 'oui') ? a : (b && b.statut === 'oui') ? b : a || b;
    c.lu = e ? {statut: e.statut, lieux: e.lieux} : {statut: 'inconnu', lieux: ''};
  });
  return note;
}
// Enseigne deja connue, y compris ses variantes : « Zara Woman », « Levi's Red » -> « zara », « levi s ».
function entreeLu_(cache, nom) {
  var k = norm_(nom);
  if (!k) return null;
  if (cache[k]) return cache[k];
  var meilleure = "";
  Object.keys(cache).forEach(function (c) {
    if (c.length >= 3 && c.length > meilleure.length && k.indexOf(c + " ") === 0 && cache[c].statut === "oui") meilleure = c;
  });
  return meilleure ? cache[meilleure] : null;
}
// Google Maps : un lieu dont le nom contient l'enseigne et qui est au Luxembourg. Les adresses
// luxembourgeoises ne disent pas toujours « Luxembourg » (« Route d'Arlon, 8050 Bertrange ») : on se
// fie d'abord aux coordonnees GPS (cadre du Grand-Duche), puis a l'adresse.
var LU_CADRE = {latMin: 49.44, latMax: 50.19, lngMin: 5.73, lngMax: 6.54};
function auLuxembourg_(p) {
  var adr = String(p.address || '');
  if (/france|belgi|deutschland|germany|allemagne|nederland/i.test(adr)) return false;
  var g = p.gps_coordinates || {};
  var lat = Number(g.latitude), lng = Number(g.longitude);
  if (!isNaN(lat) && !isNaN(lng) && (lat || lng)) {
    return lat >= LU_CADRE.latMin && lat <= LU_CADRE.latMax && lng >= LU_CADRE.lngMin && lng <= LU_CADRE.lngMax;
  }
  return /luxembourg|luxemburg|letzebuerg|\bL-\d{4}\b/i.test(adr);
}
function paramsMaps_(nom) { return {engine: 'google_maps', type: 'search', q: nom + ' Luxembourg', ll: LU_LL, hl: 'fr'}; }
function lieuxMaps_(o, nom, t) {
  var places = (o.local_results || []).concat(o.place_results ? [o.place_results] : []);
  var k = ' ' + norm_(nom) + ' ', lieux = [];
  places.forEach(function (p) {
    var titre = ' ' + norm_(p.title) + ' ';
    if (titre.indexOf(k) < 0 || !auLuxembourg_(p)) return;
    if (/permanently closed|definitivement ferme|définitivement ferm/i.test(JSON.stringify(p))) return;
    var adr = String(p.address || '');
    var m = adr.match(/\b(?:L-)?\d{4}\s+([^,]+)/), lieu = m ? m[1].replace(/\s*(Luxembourg|Luxemburg)\s*$/i, '').trim() : '';
    if (!lieu) lieu = adr.split(',').slice(-1)[0].trim().replace(/^(Luxembourg|Luxemburg)$/i, '') || 'Luxembourg';
    if (lieux.indexOf(lieu) < 0) lieux.push(lieu);
  });
  return {statut: lieux.length ? 'oui' : 'non', lieux: lieux.slice(0, 3).join(', '), t: t};
}

// Livraison au Luxembourg (choix du user 01/12 : une boutique en ligne qui livre au Luxembourg compte
// comme « Luxembourg »). Sur : site luxembourgeois (.lu, /lu/, /fr-lu/...). Sinon : avis de Gemini sur
// le marchand, affiche « a confirmer », garde 3 mois ; dans le doute Gemini repond « inconnu ».
var LIVRAISON_CACHE_JOURS = {probable: 90, non: 90, inconnu: 14};
function livreLuUrl_(u) {
  u = String(u || '');
  return /^https?:\/\/[^\/?#]+\.lu(?=[\/?#:]|$)/i.test(u) ||
    /\/(lu|lu-fr|fr-lu|fr_lu|lu_fr|lu-en|en-lu|en_lu|lu-de|de-lu|de_lu)(?=[\/?#]|$)/i.test(u) ||
    /[?&](country|pays|shipto|ship_to|countrycode)=lu(?=&|$)/i.test(u);
}
function cleMarchand_(c) {
  var h = hote_(c.url);
  return !h || /(^|\.)google\./.test(h) ? norm_(c.marchand) : h;
}
function livraisonsLu_(res, avis, db) {
  db.livraison = db.livraison || {};
  var cache = db.livraison, maint = Date.now();
  var frais = function (e) { return e && maint - e.t < (LIVRAISON_CACHE_JOURS[e.statut] || 14) * 86400000; };
  var nouveaux = {};
  res.forEach(function (c, i) {
    var k = cleMarchand_(c), a = (avis[i] || {}).livreLu;
    if (!k || !a || livreLuUrl_(c.url) || (frais(cache[k]) && !nouveaux[k])) return;
    var st = a === 'oui' ? 'probable' : a === 'non' ? 'non' : 'inconnu';
    // plusieurs articles du meme marchand : un « oui » l'emporte
    if (!nouveaux[k] || st === 'probable') { cache[k] = {statut: st, t: maint}; nouveaux[k] = true; }
  });
  res.forEach(function (c) {
    if (livreLuUrl_(c.url)) { c.livraison = {statut: 'oui'}; return; }
    var e = cache[cleMarchand_(c)];
    c.livraison = {statut: e ? e.statut : 'inconnu'};
  });
}
// Le jour ou Gemini a la recherche Google gratuite : une seule requete pour toutes les enseignes.
function luParGemini_(noms, cache, maint) {
  var r = appelIA_({modeles: modelesRecherche_(), outils: [{type: 'google_search'}], max: 4000,
    systeme: 'Tu verifies, par une recherche Google, ou des enseignes de mode ont des magasins physiques.',
    texte: 'Pour chaque enseigne ci-dessous, indique si elle a AUJOURD\'HUI au moins un magasin physique ouvert au ' +
      'Grand-Duche de Luxembourg (boutique propre, ou corner dans un grand magasin luxembourgeois). Une boutique en ' +
      'ligne qui livre au Luxembourg ne compte pas. Verifie sur le localisateur de magasins de l\'enseigne ou sur ' +
      'Google Maps. Enseignes : ' + noms.join(' ; ') + '.\nReponds UNIQUEMENT avec un JSON : ' +
      '{"enseignes":[{"nom":"","magasin_lu":"oui|non|inconnu","lieux":"ex. Luxembourg-Ville Grand-Rue, Cloche d\'Or"}]}'});
  var j = jsonLibre_(r.texte) || {}, attendus = {};
  noms.forEach(function (n) { attendus[norm_(n)] = true; });
  (j.enseignes || []).forEach(function (e) {
    var k = norm_(e.nom);
    if (!attendus[k]) return;
    var st = ['oui', 'non'].indexOf(e.magasin_lu) >= 0 ? e.magasin_lu : 'inconnu';
    cache[k] = {statut: st, lieux: st === 'oui' ? String(e.lieux || '').slice(0, 120) : '', t: maint};
  });
}

// ---------------------------------------------------------------------------
// Veille technologique (1er du mois, et bouton dans l'app)
//  - Gemini 3 a-t-il obtenu la recherche Google gratuite ? -> bascule automatique (RECHERCHE_G3)
//  - Gemini repond-il encore (lecture de fiche, classement) ? -> alerte sinon
//  - Quota SerpApi restant
//  - Nouveautes du mois (2 requetes SerpApi Google, resumees par Gemini) : offre gratuite Gemini,
//    API gratuites de recherche visuelle / de prix, offre gratuite SerpApi
// ---------------------------------------------------------------------------
function veilleMensuelle() { veille_(); }

// ---------------------------------------------------------------------------
// 04/12 (demande du user : la recherche doit se terminer meme quand il quitte l'app) : iPhone met l'app en pause
// en arriere-plan ; la suite (marque, Brave) et la verification des prix attendaient son retour (34 min vues).
// Chaque recherche est mise en file ; un declencheur (fondSosie, ~1-2 min plus tard) termine ce que l'app n'a pas
// fait : suite, verification par morceaux, prix Brave. Si l'app est active sur la recherche, il la laisse faire.
// ---------------------------------------------------------------------------
var FOND_DELAI_MS = 90000;     // l'app a 90 s pour commencer elle-meme
var FOND_BUDGET_MS = 240000;   // une execution d'arriere-plan s'arrete a 4 min (limite 6)
var FOND_MORCEAU = 3;
function appActive_(id) { try { CacheService.getScriptCache().put('actif_' + id, String(Date.now()), 900); } catch (e) {} }
function prendreSuite_(id) {
  var lock = LockService.getScriptLock();
  try { lock.waitLock(10000); } catch (e) { return false; }
  try {
    var c = CacheService.getScriptCache(), k = 'suiteEnCours_' + id, v = Number(c.get(k) || 0);
    if (v && Date.now() - v < 400000) return false;
    c.put(k, String(Date.now()), 3600);
    return true;
  } finally { lock.releaseLock(); }
}
function fileFond_(fn) {
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var sp = PropertiesService.getScriptProperties(), f = {};
    try { f = JSON.parse(sp.getProperty('FOND') || '{}'); } catch (e) {}
    var r = fn(f);
    sp.setProperty('FOND', JSON.stringify(f));
    return r;
  } finally { lock.releaseLock(); }
}
function declencherFond_(ms) {
  try {
    var deja = ScriptApp.getProjectTriggers().filter(function (t) { return t.getHandlerFunction() === 'fondSosie'; });
    if (deja.length) return;
    ScriptApp.newTrigger('fondSosie').timeBased().after(ms).create();
  } catch (e) { console.log('[sosie] FOND declencheur impossible : ' + e); }
}
function planifierFond_(rec) {
  if (!rec || !rec.id || (!rec.suite && !(rec.aVerifier > 0))) return rec;
  try {
    var compte = COMPTE_SERP_;
    fileFond_(function (f) { f[rec.id] = {t: Date.now(), compte: compte}; });
    declencherFond_(FOND_DELAI_MS);
  } catch (e) { DIAG_.push({fond: String(e.message || e).slice(0, 80)}); }
  return rec;
}
function fondSosie() {
  DEBUT_ = Date.now();
  try {
    ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === 'fondSosie') ScriptApp.deleteTrigger(t); });
  } catch (e) {}
  var file = fileFond_(function (f) { return JSON.parse(JSON.stringify(f)); });
  var ids = Object.keys(file).sort(function (a, b) { return file[a].t - file[b].t; });
  var finis = [], reste = false, cache = CacheService.getScriptCache();
  ids.forEach(function (id) {
    if (Date.now() - DEBUT_ > FOND_BUDGET_MS) { reste = true; return; }
    if (Date.now() - file[id].t > 3600000) { finis.push(id); return; }
    var actif = Number(cache.get('actif_' + id) || 0);
    if (actif && Date.now() - actif < FOND_DELAI_MS) { reste = true; return; } // l'app s'en occupe
    COMPTE_SERP_ = file[id].compte || '';
    try {
      var fait = terminerFond_(id);
      if (fait) finis.push(id); else reste = true;
    } catch (e) {
      console.log('[sosie] FOND ' + id + ' erreur : ' + String(e.message || e).slice(0, 200));
      finis.push(id);
    }
  });
  var restants = fileFond_(function (f) { finis.forEach(function (id) { delete f[id]; }); return Object.keys(f).length; });
  if (reste || restants) declencherFond_(60000);
}
// rend true quand la recherche est complete (suite faite, prix verifies)
function terminerFond_(id) {
  var lire = function () { return loadDb().recherches.filter(function (x) { return x.id === id; })[0]; };
  var rec = lire();
  if (!rec) return true;
  var t0 = Date.now();
  if (rec.suite) {
    var cache = CacheService.getScriptCache();
    if (!cache.get('suite_' + id)) {
      // etat perdu : on garde les premiers resultats
      avecDb_(function (d) { d.recherches.forEach(function (x) { if (x.id === id) x.suite = false; }); });
    } else if (!prendreSuite_(id)) {
      return false; // en cours ailleurs (l'app) : on repassera
    } else {
      var v = cache.get('suite_' + id), s0 = JSON.parse(v), produit = JSON.parse(s0.produit);
      CHRONO_ = {}; DIAG_ = []; PHOTO_REF_ = null; PRECISION_ = String(produit.precision || '');
      var db = loadDb();
      classer_(produit, chercher_(produit, null, db, null, {phase: 2, etat: JSON.parse(s0.etat)}), db, {id: id});
      cache.remove('suite_' + id);
    }
    console.log('[sosie] FOND ' + id + ' suite : ' + (Date.now() - t0) + ' ms');
    rec = lire();
  }
  if (!rec.verifie) {
    var t1 = Date.now();
    var urls = rec.resultats.filter(aVerifierApres_).sort(function (a, b) {
      return (b.presse ? 1 : 0) - (a.presse ? 1 : 0) || (b.similarite || 0) - (a.similarite || 0);
    }).slice(0, VERIF_APRES_MAX).map(function (c) { return c.url; });
    for (var i = 0; i < urls.length; i += FOND_MORCEAU) {
      if (Date.now() - DEBUT_ > FOND_BUDGET_MS) return false; // la suite au prochain passage
      verifierMorceau_(id, urls.slice(i, i + FOND_MORCEAU));
    }
    verifierFin_(id);
    console.log('[sosie] FOND ' + id + ' verification : ' + (Date.now() - t1) + ' ms');
  }
  return true;
}

var VEILLE_REQUETES = [
  'Gemini API free tier Google Search grounding',
  'free API visual product search clothing price comparison'
];
var SONDE = 'Quel temps fait-il a Luxembourg aujourd\'hui ? Une phrase.';

function veille_() {
  var sp = PropertiesService.getScriptProperties(), cle = sp.getProperty('GEMINI_API_KEY');
  var db = loadDb(), avant = db.veille || {}, sondes = [], alertes = [];
  if (!cle) throw new Error('cle GEMINI_API_KEY absente du script');

  var g3 = '', vivants = 0;
  GEMINI_MODELES.forEach(function (m) {
    var seul = requeteGemini_(cle, m, {entree: 'Dis bonjour.', max: 200});
    if (seul.code === 200) vivants++;
    sondes.push({quoi: m, code: seul.code, ok: seul.code === 200});
    if (g3) return;
    var r = requeteGemini_(cle, m, {entree: SONDE, outils: [{type: 'google_search'}], max: 400});
    sondes.push({quoi: m + ' + recherche Google', code: r.code, ok: r.code === 200});
    if (r.code === 200) g3 = m;
  });
  var ancienG3 = sp.getProperty('RECHERCHE_G3') || '';
  if (g3) {
    sp.setProperty('RECHERCHE_G3', g3);
    if (g3 !== ancienG3) alertes.push('Gemini a maintenant la recherche Google gratuite (' + g3 + ') : l\'app l\'utilise desormais pour chercher des articles et verifier les magasins.');
  } else if (ancienG3) {
    sp.deleteProperty('RECHERCHE_G3');
    alertes.push('La recherche Google gratuite n\'est plus disponible sur ' + ancienG3 + ' : retour a SerpApi seul.');
  }
  if (!vivants) alertes.push('Aucun modele Gemini gratuit ne repond (' + GEMINI_MODELES.join(', ') + ') : il faut mettre a jour la liste des modeles.');

  var serpCle = sp.getProperty(pS_('SERPAPI_KEY')), reste = -1;
  if (serpCle) {
    reste = majQuotaSerp_(serpCle);
    sondes.push({quoi: 'SerpApi', code: reste >= 0 ? 200 : 0, ok: reste >= 0, detail: reste >= 0 ? reste + ' requetes restantes ce mois' : 'compte injoignable'});
    if (reste < 0) alertes.push('SerpApi ne repond pas avec la cle enregistree.');
  }

  var depuis = avant.date ? avant.date.slice(0, 10) : Utilities.formatDate(new Date(Date.now() - 31 * 86400000), TZ, 'yyyy-MM-dd');
  var nouveautes = [];
  try {
    nouveautes = nouveautes_(depuis, serpCle, reste);
  } catch (err) {
    alertes.push('Recherche des nouveautes impossible : ' + err.message);
  }

  avecDb_(function (d) {
    d.veille = {date: Utilities.formatDate(new Date(), TZ, "yyyy-MM-dd'T'HH:mm"), sondes: sondes, alertes: alertes,
      nouveautes: nouveautes, vue: !alertes.length && !nouveautes.some(function (n) { return n.interet !== 'faible'; })};
  });
}

var CONSIGNE_VEILLE = 'Ne retiens que les nouveautes publiees depuis le %DEPUIS% qui pourraient rendre cette app meilleure ou ' +
  'moins fragile SANS rien payer : (1) changements de l\'offre gratuite de l\'API Gemini (recherche Google, lecture d\'URL, ' +
  'nouveaux modeles, retraits de modeles) ; (2) API gratuites ou a quota gratuit de recherche de produits par image (type ' +
  'Google Lens, Bing Visual Search, Pinterest Lens) ou de comparaison de prix de vetements ; (3) changements de l\'offre ' +
  'gratuite de SerpApi. Ignore ce qui est payant sans quota gratuit. Si rien de neuf, renvoie une liste vide.\n' +
  'Reponds UNIQUEMENT avec un JSON : {"nouveautes":[{"titre":"","resume":"deux phrases : quoi et en quoi ca aide l\'app",' +
  '"lien":"","date":"AAAA-MM-JJ","interet":"fort|moyen|faible"}]}';
var SYS_VEILLE = 'Tu fais une veille technologique pour un developpeur qui a une app personnelle gratuite de recherche ' +
  'd\'articles de mode similaires (Google Apps Script + API Gemini gratuite + SerpApi gratuit).';

function nouveautes_(depuis, serpCle, reste) {
  var consigne = CONSIGNE_VEILLE.replace('%DEPUIS%', depuis), r;
  if (modelesRecherche_().length) {
    r = appelIA_({modeles: modelesRecherche_(), outils: [{type: 'google_search'}], max: 5000, systeme: SYS_VEILLE,
      texte: 'Cherche sur le web. ' + consigne});
  } else {
    if (!serpCle) throw new Error('ni recherche Google Gemini ni cle SerpApi');
    if (reste >= 0 && reste < VEILLE_REQUETES.length + SERP_RESERVE) throw new Error('quota SerpApi du mois epuise');
    var resultats = [];
    VEILLE_REQUETES.forEach(function (q) {
      var o = serpApi_(serpCle, {engine: 'google', q: q, tbs: 'qdr:m', hl: 'en', num: 10});
      (o.organic_results || []).slice(0, 10).forEach(function (x) {
        resultats.push('- ' + (x.title || '') + ' | ' + (x.date || '') + ' | ' + (x.link || '') + '\n  ' + (x.snippet || ''));
      });
    });
    if (!resultats.length) return [];
    r = appelIA_({modeles: GEMINI_MODELES, max: 5000, systeme: SYS_VEILLE,
      texte: 'Voici des resultats Google du dernier mois :\n' + resultats.join('\n') + '\n\nA partir de ces resultats SEULEMENT ' +
        '(le lien doit etre celui d\'un resultat). ' + consigne});
  }
  var j = jsonLibre_(r.texte) || {};
  return (j.nouveautes || []).slice(0, 8).map(function (n) {
    return {titre: String(n.titre || '').slice(0, 120), resume: String(n.resume || '').slice(0, 400),
      lien: urlPropre_(n.lien) || '', date: String(n.date || '').slice(0, 10),
      interet: ['fort', 'moyen', 'faible'].indexOf(n.interet) >= 0 ? n.interet : 'moyen'};
  }).filter(function (n) { return n.titre; });
}

// A lancer une fois depuis l'editeur : autorisations, veille mensuelle, premiere veille.
function installer() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'veilleMensuelle') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('veilleMensuelle').timeBased().onMonthDay(1).atHour(9).inTimezone(TZ).create();
  getDbFile();
  DriveApp.getRootFolder(); // autorisation Drive (photos temporaires pour Google Lens)
  try { veille_(); Logger.log('Veille faite : ' + JSON.stringify(loadDb().veille)); }
  catch (err) { Logger.log('Veille : ' + err.message); }
}

// A lancer depuis l'editeur pour verifier les cles sans afficher leur valeur.
function testCles() {
  var sp = PropertiesService.getScriptProperties(), cle = sp.getProperty('GEMINI_API_KEY');
  Logger.log('API_KEY : ' + (sp.getProperty('API_KEY') ? 'presente' : 'ABSENTE'));
  if (!cle) Logger.log('GEMINI_API_KEY : ABSENTE');
  else GEMINI_MODELES.forEach(function (m) {
    var r = requeteGemini_(cle, m, {entree: 'Dis bonjour.', max: 200});
    var r2 = requeteGemini_(cle, m, {entree: SONDE, outils: [{type: 'google_search'}], max: 400});
    var r3 = requeteGemini_(cle, m, {entree: 'Donne le titre de la page https://www.wikipedia.org en une ligne.', outils: [{type: 'url_context'}], max: 400});
    Logger.log(m + ' : seul HTTP ' + r.code + ', recherche Google HTTP ' + r2.code + ', lecture d\'URL HTTP ' + r3.code +
      (r3.code !== 200 && r3.msg ? ' (' + r3.msg + ')' : ''));
  });
  Logger.log('Recherche Google par Gemini active : ' + (modelesRecherche_()[0] || 'non (SerpApi seul)'));
  var s = sp.getProperty(pS_('SERPAPI_KEY'));
  Logger.log('SERPAPI_KEY : ' + (s ? 'presente, ' + majQuotaSerp_(s) + ' requetes restantes' : 'absente (Lens et Shopping inactifs)'));
}

// ---------------------------------------------------------------------------
// Gemini (API Interactions, store:false : rien n'est garde cote Google)
// ---------------------------------------------------------------------------
function modelesRecherche_() {
  var g3 = PropertiesService.getScriptProperties().getProperty('RECHERCHE_G3');
  return g3 ? [g3] : [];
}
function schemaGemini_(s) { // sans additionalProperties (pas toujours accepte)
  if (Array.isArray(s)) return s.map(schemaGemini_);
  if (!s || typeof s !== 'object') return s;
  var o = {};
  Object.keys(s).forEach(function (k) { if (k !== 'additionalProperties') o[k] = schemaGemini_(s[k]); });
  return o;
}
function reqGemini_(cle, modele, q) {
  var payload = {model: modele, input: q.entree, store: false};
  if (q.systeme) payload.system_instruction = q.systeme;
  if (q.outils) payload.tools = q.outils;
  if (q.schema) payload.response_format = {type: 'text', mime_type: 'application/json', schema: schemaGemini_(q.schema)};
  var gc = {max_output_tokens: q.max || 4000};
  if (/^gemini-3/.test(modele)) gc.thinking_level = q.reflexion || (/lite$/.test(modele) ? 'minimal' : 'low');
  payload.generation_config = gc;
  return {url: 'https://generativelanguage.googleapis.com/v1beta/interactions', method: 'post', contentType: 'application/json',
    muteHttpExceptions: true, headers: {'x-goog-api-key': cle, 'Api-Revision': '2026-05-20'}, payload: JSON.stringify(payload)};
}
function requeteGemini_(cle, modele, q) {
  var req = reqGemini_(cle, modele, q), t0 = Date.now(), rep;
  try {
    rep = UrlFetchApp.fetch(req.url, req);
  } catch (err) {
    return {code: 0, corps: {}, brut: '', ms: Date.now() - t0, msg: String(err.message || err).slice(0, 160)};
  }
  return lireRepGemini_(rep, t0);
}
function lireRepGemini_(rep, t0) {
  var brut = rep.getContentText() || '', corps = {};
  try { corps = JSON.parse(brut || '{}'); } catch (e) {}
  if (Array.isArray(corps)) corps = corps[0] || {};
  return {code: rep.getResponseCode(), corps: corps, brut: brut, ms: Date.now() - t0,
    msg: corps.error && corps.error.message ? String(corps.error.message).slice(0, 160) : ''};
}
// o : {modeles, systeme, texte, image:{data,type}, outils, schema, max}
function entreeIA_(o) {
  var entree = [];
  if (o.image) entree.push({type: 'image', data: o.image.data, mime_type: o.image.type});
  (o.images || []).forEach(function (im) { entree.push({type: 'image', data: im.data, mime_type: im.type}); });
  entree.push({type: 'text', text: o.texte});
  return entree;
}
function sortieIA_(o, m, corps) {
  var t = texteGemini_(corps);
  if (!t) return null;
  var out = {texte: t, modele: m, citations: citations_(corps)};
  if (o.schema) {
    try { out.json = JSON.parse(t); } catch (e) { out.json = jsonLibre_(t); }
    if (!out.json) return null;
  }
  return out;
}
// 03/12 (temps de reponse) : plusieurs appels IA EN MEME TEMPS (1er modele de chacun) ; un appel en echec
// repart seul par appelIA_ (modeles suivants, nouvel essai). Rend, pour chacun, la sortie ou {erreur}.
// 04/12 (temps : classement de 42 a 124 s sous surcharge) : un modele qui vient de repondre 503 passe en dernier
// pendant SATURE_MS (au lieu d'etre re-essaye a chaque appel : 503 rendus en 13 a 35 s) ; et les appels en echec
// repartent ENSEMBLE sur le modele suivant, plus un par un.
var SATURE_MS = 300000;
function noteSature_(m) { try { CacheService.getScriptCache().put('sature_' + m, String(Date.now()), Math.round(SATURE_MS / 1000)); } catch (e) {} }
function ordreModeles_(modeles) {
  var c = CacheService.getScriptCache(), sat = {};
  try { var v = c.getAll(modeles.map(function (m) { return 'sature_' + m; })); modeles.forEach(function (m) { if (v['sature_' + m]) sat[m] = 1; }); } catch (e) {}
  return modeles.filter(function (m) { return !sat[m]; }).concat(modeles.filter(function (m) { return sat[m]; }));
}
function appelsIA_(liste) {
  var cle = PropertiesService.getScriptProperties().getProperty('GEMINI_API_KEY');
  if (!cle) return liste.map(function () { return {erreur: new Error('IA non configuree')}; });
  var res = liste.map(function () { return null; });
  var essais = liste.map(function (o) { return ordreModeles_(o.modeles); });
  // 2 vagues en parallele : 1er modele de chacun, puis le suivant pour ceux qui ont echoue
  for (var vague = 0; vague < 2; vague++) {
    var idx = [];
    liste.forEach(function (o, k) { if (!res[k] && essais[k][vague]) idx.push(k); });
    if (!idx.length) break;
    var t0 = Date.now(), reps = [];
    try {
      reps = UrlFetchApp.fetchAll(idx.map(function (k) {
        var o = liste[k];
        return reqGemini_(cle, essais[k][vague], {entree: entreeIA_(o), systeme: o.systeme, outils: o.outils, schema: o.schema, max: o.max, reflexion: o.reflexion});
      }));
    } catch (e) { reps = []; }
    idx.forEach(function (k, j) {
      var m = essais[k][vague];
      try {
        if (!reps[j]) return;
        var r = lireRepGemini_(reps[j], t0);
        console.log('[sosie] gemini ' + m + ' HTTP ' + r.code + ' en ' + r.ms + ' ms (parallele)');
        if (r.code === 503 || r.code === 500) noteSature_(m);
        var out = r.code === 200 ? sortieIA_(liste[k], m, r.corps) : null;
        if (out) res[k] = out;
      } catch (e) {}
    });
  }
  return liste.map(function (o, k) {
    if (res[k]) return res[k];
    try { return appelIA_(o); } catch (e2) { return {erreur: e2}; }
  });
}
function appelIA_(o) {
  var cle = PropertiesService.getScriptProperties().getProperty('GEMINI_API_KEY');
  if (!cle) throw new Error('IA non configuree (cle GEMINI_API_KEY absente du script)');
  var entree = entreeIA_(o);
  var trace = [], quota = 0, sature = 0, modeles = ordreModeles_(o.modeles);
  for (var tour = 0; tour < 2; tour++) {
    if (tour) Utilities.sleep(2000);
    for (var i = 0; i < modeles.length; i++) {
      var m = modeles[i];
      var r = requeteGemini_(cle, m, {entree: entree, systeme: o.systeme, outils: o.outils, schema: o.schema, max: o.max, reflexion: o.reflexion});
      var code = r.code;
      trace.push(m.replace('gemini-', '') + ' ' + code);
      console.log("[sosie] gemini " + m + " HTTP " + code + " en " + r.ms + " ms" + (r.msg ? " : " + r.msg : ""));
      if (code === 404) continue;
      if (code === 429) { quota++; continue; }
      if (code === 503 || code === 500 || code === 0) { sature++; if (code) noteSature_(m); continue; }
      if (code === 400 && /api key/i.test(r.msg) || code === 401 || code === 403) throw new Error('cle Gemini refusee (' + code + (r.msg ? ' : ' + r.msg : '') + ')');
      if (code === 400 && o.outils) continue; // outil refuse par ce modele : suivant
      if (code !== 200) throw new Error('service IA indisponible (' + m + ' ' + code + (r.msg ? ' : ' + r.msg : '') + ')');
      var t = texteGemini_(r.corps);
      if (!t) { trace.push('vide'); continue; }
      var out = {texte: t, modele: m, citations: citations_(r.corps)};
      if (o.schema) {
        try { out.json = JSON.parse(t); } catch (e) { out.json = jsonLibre_(t); }
        if (!out.json) { trace.push('illisible'); continue; }
      }
      return out;
    }
    if (!sature || Date.now() - DEBUT_ > IA_REESSAI_MAX_MS) break;
  }
  throw new Error((sature ? 'service IA surcharge, reessaie dans un instant'
    : quota ? 'quota gratuit de l\'IA atteint, reessaie plus tard' : 'aucun modele IA n\'a repondu') + ' (' + trace.join(', ') + ')');
}
function texteGemini_(corps) {
  var t = (corps.steps || []).filter(function (s) { return s.type !== 'thought' && s.content; }).map(function (s) {
    return (s.content || []).filter(function (c) { return (!c.type || c.type === 'text') && typeof c.text === 'string'; })
      .map(function (c) { return c.text; }).join('');
  }).join('');
  if (!t && corps.output_text) t = corps.output_text;
  if (!t && corps.candidates && corps.candidates[0]) {
    t = ((corps.candidates[0].content || {}).parts || []).filter(function (p) { return !p.thought; }).map(function (p) { return p.text || ''; }).join('');
  }
  return String(t || '').trim();
}
function citations_(corps) {
  var out = [];
  (corps.steps || []).forEach(function (s) {
    (s.content || []).forEach(function (c) {
      (c.annotations || []).forEach(function (a) { if (a.url) out.push({url: a.url, titre: a.title || ''}); });
    });
  });
  return out;
}
// JSON dans une reponse libre (blocs ```json, texte autour)
function jsonLibre_(t) {
  t = String(t || '').replace(/```(?:json)?/gi, '');
  var d = t.search(/[\[{]/);
  if (d < 0) return null;
  var ouvre = t[d], ferme = ouvre === '{' ? '}' : ']';
  for (var f = t.lastIndexOf(ferme); f > d; f = t.lastIndexOf(ferme, f - 1)) {
    try { return JSON.parse(t.slice(d, f + 1)); } catch (e) {}
  }
  return null;
}
function exempleSchema_(s) {
  if (!s) return '';
  if (s.type === 'object') { var o = {}; Object.keys(s.properties).forEach(function (k) { o[k] = exempleSchema_(s.properties[k]); }); return o; }
  if (s.type === 'array') return [exempleSchema_(s.items)];
  if (s.type === 'number' || s.type === 'integer') return 0;
  if (s.type === 'boolean') return false;
  return s.enum ? s.enum.join('|') : '';
}

// ---------------------------------------------------------------------------
// Pages produit : donnees structurees (JSON-LD schema.org Product, Open Graph) et texte
// ---------------------------------------------------------------------------
// 04/12 (recherches Zalando Prive coupees a 6 min) : certains sites ne repondent jamais aux robots ; Apps Script les
// attend sans fin, et un seul tel lien bloque tout un lot de verification. Site lent = plus attendu pendant 6 h.
var SITES_LENTS = /(^|\.)zalando-prive\.(fr|com|de|it|es|be|nl|pl)$/i;
var LENT_MS = 15000;
function hoteLent_(u) {
  var h = hote_(u);
  if (!h) return false;
  if (SITES_LENTS.test(h)) return true;
  try {
    var c = CacheService.getScriptCache();
    if (c.get('lent_' + h)) return true;
    // 04/12 : page ouverte il y a plus de 90 s sans retour = l'execution a ete coupee en l'attendant
    var v = Number(c.get('vp_' + h) || 0);
    if (v && Date.now() - v > 90000) { c.put('lent_' + h, '1', 21600); return true; }
  } catch (e) {}
  return false;
}
// 04/12 : sites en cours d'ouverture, pour reperer celui qui ne repond jamais (Apps Script ne sait pas limiter
// l'attente d'une page, et les journaux d'une execution coupee sont perdus)
function marqueOuverture_(urls, oui) {
  try {
    var c = CacheService.getScriptCache();
    urls.forEach(function (u) { var h = hote_(u); if (!h) return; if (oui) c.put('vp_' + h, String(Date.now()), 900); else c.remove('vp_' + h); });
  } catch (e) {}
}
function noteLent_(u) {
  var h = hote_(u);
  if (!h) return;
  try { CacheService.getScriptCache().put('lent_' + h, '1', 21600); } catch (e) {}
  DIAG_.push({siteLent: h});
}
var UA_BUREAU = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
function lirePage_(url) {
  if (hoteLent_(url)) return {ok: false, code: -2, html: '', lent: true};
  var lent = false;
  var essai = function (ua) {
    var t = Date.now();
    try {
      var rep = UrlFetchApp.fetch(url, {muteHttpExceptions: true, followRedirects: true,
        headers: {'User-Agent': ua, 'Accept': 'text/html,application/xhtml+xml', 'Accept-Language': 'fr-FR,fr;q=0.9,en;q=0.6'}});
      var code = rep.getResponseCode();
      if (Date.now() - t > LENT_MS) { lent = true; noteLent_(url); }
      return {ok: code < 400, code: code, html: code < 400 ? String(rep.getContentText() || '').slice(0, 1500000) : ''};
    } catch (err) {
      if (Date.now() - t > LENT_MS) { lent = true; noteLent_(url); }
      return {ok: false, code: -1, html: ''};
    }
  };
  var r = essai(UA);
  if (lent) { r.lent = true; return r; } // pas de 2e essai sur un site qui a deja fait attendre
  // refus, ou page sans fiche produit (controle anti-robots) : 2e essai en navigateur de bureau
  if (!r.ok || !/application\/ld\+json|og:image|og:title/i.test(r.html)) {
    var r2 = essai(UA_BUREAU);
    r2.essais = 2;
    if (r2.ok && (!r.ok || r2.html.length > r.html.length)) return r2;
    r.essais = 2;
  }
  return r;
}
// Nom du modele et couleur dans l'adresse : /fr-fr/product/pull-joseph/marron-glace -> pull joseph, marron glace
var MOTS_ADRESSE_VIDES = /^(campaigns?|campagnes?|ventes?|sales?|product|products|produit|produits|p|item|items|shop|e-shop|eshop|boutique|collection|collections|catalog|catalogue|article|articles|fr|en|de|lu|be|femme|homme|women|men|w|m)$/i;
function indicesUrl_(url) {
  if (!url) return [];
  var chemin = String(url).replace(/^https?:\/\/[^\/]+/i, '').split(/[?#]/)[0];
  return chemin.split('/').map(function (seg) {
    try { seg = decodeURIComponent(seg); } catch (e) {}
    return seg.replace(/\.(html?|php|aspx?)$/i, '');
  }).filter(function (seg) {
    return seg && !/^[a-z]{2}([-_][a-z]{2})?$/i.test(seg) && !MOTS_ADRESSE_VIDES.test(seg) &&
      !/^[0-9]+$/.test(seg) && !/^[a-z0-9]{12,}$/i.test(seg) && /[a-z]/i.test(seg);
  }).map(function (seg) {
    return seg.replace(/[-_+]+/g, ' ').replace(/\b[a-z]*\d{4,}[a-z0-9]*\b/gi, '').replace(/\s+/g, ' ').trim().toLowerCase();
  }).filter(function (m) { return m.length >= 3; }).slice(0, 4);
}
function infosPage_(html) {
  html = String(html || '');
  var o = {nom: '', marque: '', prix: 0, devise: '', image: '', description: '', matiere: '', rupture: false, texte: ''};
  var blocs = html.match(/<script[^>]+application\/ld\+json[^>]*>[\s\S]*?<\/script>/gi) || [];
  var produits = [];
  var parcourt = function (x) {
    if (!x || typeof x !== 'object') return;
    if (Array.isArray(x)) { x.forEach(parcourt); return; }
    var t = [].concat(x['@type'] || []).join(' ');
    if (/\bProduct(Group)?\b/.test(t)) produits.push(x);
    if (x['@graph']) parcourt(x['@graph']);
    if (x.hasVariant) parcourt(x.hasVariant);
  };
  blocs.forEach(function (b) {
    var j = b.replace(/^<script[^>]*>/i, '').replace(/<\/script>$/i, '').trim();
    try { parcourt(JSON.parse(j)); } catch (e) {
      try { parcourt(JSON.parse(j.replace(/[\u0000-\u001f]+/g, ' '))); } catch (e2) {}
    }
  });
  produits.forEach(function (p) {
    if (!o.nom && p.name) o.nom = decode_(String(p.name));
    var b = p.brand; if (!o.marque && b) o.marque = decode_(String(typeof b === 'object' ? (Array.isArray(b) ? (b[0] || {}).name || b[0] : b.name) || '' : b));
    if (!o.image && p.image) { var im = [].concat(p.image)[0]; o.image = typeof im === 'object' ? im.url || im.contentUrl || '' : String(im); }
    if (!o.description && p.description) o.description = decode_(String(p.description)).slice(0, 600);
    if (!o.matiere && p.material) o.matiere = decode_([].concat(p.material).join(', ')).slice(0, 160);
    [].concat(p.offers || []).forEach(function (of) {
      if (!of) return;
      [].concat(of.offers || of).forEach(function (f) {
        var v = Number(String(f.price != null ? f.price : f.lowPrice != null ? f.lowPrice : (f.priceSpecification || {}).price || '').replace(',', '.'));
        if (v > 0 && (!o.prix || v < o.prix)) { o.prix = v; o.devise = String(f.priceCurrency || (f.priceSpecification || {}).priceCurrency || o.devise || ''); }
        if (/OutOfStock|SoldOut/i.test(String(f.availability || ''))) o.rupture = true;
      });
    });
  });
  var meta = function (nom) {
    var re = new RegExp('<meta[^>]+(?:property|name|itemprop)=["\']' + echappeRe_(nom) + '["\'][^>]*>', 'i'), m = html.match(re);
    if (!m) return '';
    var c = m[0].match(/content=["\']([^"\']*)["\']/i);
    return c ? decode_(c[1]) : '';
  };
  if (!o.nom) o.nom = meta('og:title');
  if (!o.image) o.image = meta('og:image') || meta('og:image:secure_url');
  if (!o.marque) o.marque = meta('product:brand') || meta('og:brand');
  o.produit = produits.length > 0 || /product/i.test(meta('og:type')) || !!meta('product:price:amount');
  if (!o.prix) {
    var pm = Number(String(meta('product:price:amount') || meta('og:price:amount') || meta('price')).replace(',', '.'));
    if (pm > 0) { o.prix = pm; o.devise = meta('product:price:currency') || meta('og:price:currency') || meta('priceCurrency') || o.devise; }
  }
  if (!o.description) o.description = meta('og:description') || meta('description');
  o.devise = String(o.devise || '').toUpperCase().slice(0, 3);
  if (o.image && /^\/\//.test(o.image)) o.image = 'https:' + o.image;
  o.image = urlPropre_(o.image) || '';
  o.texte = decode_(html.replace(/<(script|style|noscript|svg|template)[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ').trim().slice(0, 20000);
  return o;
}
function compositionTexte_(t) {
  var m = String(t || '').match(/(\d{1,3}\s?%\s?[a-zA-ZÀ-ſ][a-zA-ZÀ-ſ ]{2,20}(?:[,/ ]+(?:et )?\d{1,3}\s?%\s?[a-zA-ZÀ-ſ][a-zA-ZÀ-ſ ]{2,20}){0,4})/);
  return m ? m[1].trim().slice(0, 140) : '';
}
function decode_(s) {
  return String(s || '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, '\'')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&euro;/g, 'EUR')
    .replace(/&#(\d+);/g, function (_, n) { return String.fromCharCode(Number(n)); })
    .replace(/&#x([0-9a-f]+);/gi, function (_, n) { return String.fromCharCode(parseInt(n, 16)); });
}

// Photo envoyee par l'app : Google Lens ne lit qu'une image publique -> fichier Drive temporaire
// partage par lien, mis a la corbeille juste apres la recherche.
function photoPublique_(photo) {
  var dossier = dossier_();
  var f = dossier.createFile(Utilities.newBlob(Utilities.base64Decode(photo.data), photo.type, 'lens-' + Date.now() + '.jpg'));
  f.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
  return {fichier: f, url: 'https://drive.google.com/uc?export=view&id=' + f.getId()};
}
function photoPropre_(p) {
  if (!p || !p.data) return null;
  if (!/^image\/(jpeg|png|webp)$/.test(String(p.type))) throw new Error('format de photo non pris en charge');
  if (String(p.data).length > 4000000) throw new Error('photo trop lourde');
  return {data: String(p.data), type: String(p.type)};
}

// ---------------------------------------------------------------------------
// Outils
// ---------------------------------------------------------------------------
function descProduit_(p) {
  return [
    (p.nom || '') + (p.marque ? ' de ' + p.marque : ''),
    p.marqueProbable && !p.marque ? 'Marque probable (deduite des pages montrant la meme photo) : ' + p.marqueProbable : '',
    'Type : ' + (p.categorie || '?') + (p.genre ? ' (' + p.genre + ')' : ''),
    p.couleur ? 'Couleur : ' + p.couleur : '',
    p.coupe ? 'Coupe : ' + p.coupe : '',
    p.composition ? 'Composition : ' + p.composition : '',
    p.prix ? 'Prix : ' + p.prix + ' ' + (p.devise || 'EUR') : 'Prix inconnu',
    p.details && p.details.length ? 'Details : ' + p.details.join(' ; ') : '',
    p.qualite ? 'Qualite : ' + p.qualite : '',
    p.precision ? 'EXIGENCE DE L\'UTILISATEUR : ' + p.precision + ' (un candidat qui ne la respecte pas : ressemblance 3 au plus)' : ''
  ].filter(String).join('\n');
}
// Les liens Google Shopping arrivent parfois avec des espaces non encodes (« q=pull femme ») : on les
// encode au lieu de rejeter le lien (02/12 : 40 articles recus, 0 lu).
function urlPropre_(u) {
  u = String(u || '').trim().replace(/[)\].,;]+$/, '');
  if (/^https?:\/\//i.test(u)) u = u.replace(/\s+/g, '%20');
  return /^https?:\/\/[^\s/$.?#][^\s]*$/i.test(u) ? u.slice(0, 2000) : '';
}
function hote_(u) { var m = String(u || '').match(/^https?:\/\/([^\/?#]+)/i); return m ? m[1].toLowerCase().replace(/^www\./, '') : ''; }
function norm_(s) {
  return String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
}
function echappeRe_(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
function borne_(v, a, b) { v = Math.round(Number(v)); return isNaN(v) ? a : Math.max(a, Math.min(b, v)); }

function compteJour_(incremente) {
  var sp = PropertiesService.getScriptProperties();
  var jour = Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd'), c = String(sp.getProperty('RECHERCHES_JOUR') || '').split('|');
  var n = c[0] === jour ? Number(c[1]) || 0 : 0;
  if (!incremente) return n;
  if (RECHERCHES_MAX_JOUR && n >= RECHERCHES_MAX_JOUR) throw new Error('limite de ' + RECHERCHES_MAX_JOUR + ' recherches par jour atteinte');
  sp.setProperty('RECHERCHES_JOUR', jour + '|' + (n + 1));
  return n + 1;
}

// ---------------------------------------------------------------------------
// Base : Drive Sosie/db.json
// ---------------------------------------------------------------------------
var DB_FILE_ = null;
function defaultDb() { return {recherches: [], lu: {}, livraison: {}, veille: null, reglages: {pays: 'fr'}}; }
function dossier_() {
  var it = DriveApp.getFoldersByName(DB_FOLDER_NAME);
  return it.hasNext() ? it.next() : DriveApp.createFolder(DB_FOLDER_NAME);
}
function getDbFile() {
  if (DB_FILE_) return DB_FILE_;
  var sp = PropertiesService.getScriptProperties(), id = sp.getProperty('DB_FILE_ID');
  if (id) {
    try { var f = DriveApp.getFileById(id); if (!f.isTrashed()) return (DB_FILE_ = f); } catch (err) {}
  }
  var dossier = dossier_(), files = dossier.getFilesByName(DB_FILE_NAME);
  var file = files.hasNext() ? files.next() : dossier.createFile(DB_FILE_NAME, JSON.stringify(defaultDb()), MimeType.PLAIN_TEXT);
  sp.setProperty('DB_FILE_ID', file.getId());
  return (DB_FILE_ = file);
}
function loadDb() {
  var db;
  try { db = JSON.parse(getDbFile().getBlob().getDataAsString()); } catch (err) { db = defaultDb(); }
  var d = defaultDb();
  Object.keys(d).forEach(function (k) { if (db[k] == null) db[k] = d[k]; });
  if (!db.reglages.pays) db.reglages.pays = 'fr';
  return db;
}
// Lecture-modification-ecriture sous verrou (les recherches longues ne tiennent pas le verrou).
function avecDb_(fn) {
  var lock = LockService.getScriptLock();
  lock.waitLock(45000); // 04/12 : verification en parallele -> plusieurs ecritures a la suite
  try {
    var db = loadDb();
    fn(db);
    getDbFile().setContent(JSON.stringify(db));
  } finally {
    lock.releaseLock();
  }
}
