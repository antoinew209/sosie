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

var DB_FOLDER_NAME = 'Sosie';
var DB_FILE_NAME = 'db.json';
var TZ = 'Europe/Luxembourg';
var HISTORIQUE_MAX = 40;
var RECHERCHES_MAX_JOUR = 25;          // garde-fou : quotas gratuits Gemini et SerpApi
var SERP_PAR_RECHERCHE = 2;            // Lens + Shopping
var SERP_RESERVE = 0;                  // requetes SerpApi a ne jamais entamer
var CANDIDATS_MAX = 36;                // envoyes au classement
var VERIF_MAX = 24;                    // pages candidates ouvertes pour verifier lien et prix
var LU_CACHE_JOURS = {oui: 365, non: 180, inconnu: 14}; // un magasin ouvert ferme rarement : on economise SerpApi
var PAYS = ['fr', 'be', 'de', 'nl', 'it'];

// Gemini 3.x : gratuits, sans recherche Google. Le plus rapide d'abord, les autres en secours.
var GEMINI_MODELES = ['gemini-3.5-flash-lite', 'gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.1-flash-lite'];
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

function handle(body) {
  try {
    var cle = PropertiesService.getScriptProperties().getProperty('API_KEY');
    if (!cle || body.key !== cle) return {error: 'cle invalide'};
    var fn = FUNCTIONS[body.fn];
    if (typeof fn !== 'function') return {error: 'fonction inconnue: ' + body.fn};
    var args = Array.isArray(body.args) ? body.args : body.args && typeof body.args === 'object' ? [body.args] : [];
    return {result: fn.apply(null, args)};
  } catch (err) {
    return {error: String(err && err.message || err)};
  }
}

var FUNCTIONS = {
  data: function () { return etat_(); },
  analyser: function (entree) { return analyser_(entree || {}); },
  chercher: function (produit, photo) { return chercher_(produit || {}, photo || null); },
  classer: function (produit, recolte) { return classer_(produit || {}, recolte || {}); },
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
  veilleVue: function () { avecDb_(function (db) { if (db.veille) db.veille.vue = true; }); return etat_(); }
};

function etat_() {
  var db = loadDb(), sp = PropertiesService.getScriptProperties();
  return {
    historique: db.recherches.map(function (r) {
      var best = (r.resultats || []).filter(function (x) { return x.garder && x.prix > 0; })
        .sort(function (a, b) { return a.prix - b.prix; })[0];
      return {id: r.id, date: r.date, nom: r.produit.nom, marque: r.produit.marque, prix: r.produit.prix,
        devise: r.produit.devise, image: r.produit.image, nb: (r.resultats || []).filter(function (x) { return x.garder; }).length,
        moinsCher: best ? best.prix : 0};
    }),
    reglages: db.reglages,
    veille: db.veille || null,
    config: {
      gemini: !!sp.getProperty('GEMINI_API_KEY'),
      serpapi: !!sp.getProperty('SERPAPI_KEY'),
      serpReste: Number(sp.getProperty('SERP_RESTE') || -1),
      modeleRecherche: modelesRecherche_()[0],
      recherchesJour: compteJour_(false)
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
    marque: {type: 'string', description: 'Marque, vide si inconnue'},
    categorie: {type: 'string', description: 'Type de vetement ou accessoire, ex. jean, pull, baskets'},
    genre: {type: 'string', enum: ['femme', 'homme', 'mixte', 'enfant', 'inconnu']},
    couleur: {type: 'string'},
    coupe: {type: 'string', description: 'Coupe ou forme, ex. droite taille haute, oversize'},
    composition: {type: 'string', description: 'Matieres avec pourcentages si connues, vide sinon'},
    prix: {type: 'number', description: 'Prix de vente actuel, 0 si inconnu'},
    devise: {type: 'string', description: 'Code ISO, ex. EUR'},
    details: {type: 'array', items: {type: 'string'}, description: '3 a 6 details distinctifs (style, finitions, matiere)'},
    qualite: {type: 'string', description: 'Une phrase : ce qui fait la qualite de cet article (matiere, grammage, fabrication)'},
    requete: {type: 'string', description: 'Requete Google Shopping en francais, 3 a 7 mots, SANS la marque, pour trouver des articles ressemblants'}
  },
  required: ['nom', 'marque', 'categorie', 'genre', 'couleur', 'coupe', 'composition', 'prix', 'devise', 'details', 'qualite', 'requete']
};
var SYS_ANALYSE = 'Tu es un acheteur mode expert. On te donne un vetement ou accessoire (fiche produit, photo ou ' +
  'description). Decris-le pour pouvoir lui trouver des equivalents dans d\'autres marques : type exact, coupe, couleur, ' +
  'matiere, details qui comptent pour le style et pour la qualite. N\'invente ni prix ni composition : laisse 0 ou vide ' +
  'si l\'information n\'est pas donnee. Reponds en francais.';

function analyser_(e) {
  var texte = String(e.texte || '').trim().slice(0, 800);
  var url = urlPropre_(e.url) || urlPropre_((texte.match(/https?:\/\/\S+/) || [''])[0]);
  if (url && !e.url) texte = texte.replace(/https?:\/\/\S+/, '').trim();
  var photo = photoPropre_(e.photo);
  if (!url && !texte && !photo) throw new Error('colle un lien, ajoute une photo ou decris l\'article');
  compteJour_(true);

  var infos = {}, lu = false;
  if (url) {
    var page = lirePage_(url);
    if (page.ok) { infos = infosPage_(page.html); lu = infos.texte.length > 200 || !!infos.nom; }
  }
  var consigne = [];
  if (url) consigne.push('Lien de la fiche produit : ' + url);
  if (infos.nom) consigne.push('Donnees structurees de la page : ' + JSON.stringify({nom: infos.nom, marque: infos.marque,
    prix: infos.prix, devise: infos.devise, matiere: infos.matiere, description: infos.description}));
  if (lu) consigne.push('Texte de la page (extrait) :\n' + infos.texte.slice(0, 9000));
  if (texte) consigne.push('Precisions de l\'utilisateur : ' + texte);
  if (photo) consigne.push('Une photo de l\'article est jointe.');

  var r, p;
  if (url && !lu) {
    // page fermee aux robots : Gemini la lit avec son outil de lecture d'URL (gratuit)
    try {
      r = appelIA_({modeles: GEMINI_MODELES, systeme: SYS_ANALYSE, image: photo, outils: [{type: 'url_context'}],
        texte: consigne.join('\n\n') + '\n\nLis la page du lien puis reponds UNIQUEMENT avec un objet JSON de la forme ' +
          JSON.stringify(exempleSchema_(SCHEMA_PRODUIT)) + '.'});
      p = jsonLibre_(r.texte);
    } catch (err) { p = null; }
    if (!p && !texte && !photo) throw new Error('le site refuse la lecture de sa page : ajoute une capture d\'ecran ou une description');
  }
  if (!p) {
    r = appelIA_({modeles: GEMINI_MODELES, systeme: SYS_ANALYSE, image: photo, schema: SCHEMA_PRODUIT, texte: consigne.join('\n\n')});
    p = r.json;
  }
  return produitPropre_(p, infos, url);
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
    requete: s(p.requete, 80) || s(p.categorie + ' ' + p.couleur, 80),
    image: infos.image || '',
    url: url || ''
  };
  if (o.marque && o.requete.toLowerCase().indexOf(o.marque.toLowerCase()) >= 0) {
    o.requete = o.requete.replace(new RegExp(echappeRe_(o.marque), 'ig'), '').replace(/\s+/g, ' ').trim();
  }
  return o;
}

// ---------------------------------------------------------------------------
// 2. Recolte des candidats : Google Lens, Google Shopping, recherche Gemini
// ---------------------------------------------------------------------------
function chercher_(produit, photo) {
  var db = loadDb(), pays = db.reglages.pays || 'fr';
  var notes = [], sources = [], cands = [];
  photo = photoPropre_(photo);

  var serp = serpDispo_();
  if (!serp.cle) notes.push('Google Lens et Shopping inactifs (pas de cle SerpApi).');
  else if (serp.reste >= 0 && serp.reste < SERP_PAR_RECHERCHE + SERP_RESERVE) notes.push('Quota SerpApi du mois epuise : recherche Gemini seule.');
  else {
    var imgUrl = produit.image, fichier = null;
    try {
      if (!imgUrl && photo) { fichier = photoPublique_(photo); imgUrl = fichier.url; }
      if (imgUrl) {
        try { var l = lens_(serp.cle, imgUrl, pays); cands = cands.concat(l); sources.push('Google Lens (' + l.length + ')'); }
        catch (err) { notes.push('Google Lens : ' + err.message); }
      }
    } finally {
      if (fichier) { try { fichier.fichier.setTrashed(true); } catch (e2) {} }
    }
    if (produit.requete) {
      try { var s = shopping_(serp.cle, produit, pays); cands = cands.concat(s); sources.push('Google Shopping (' + s.length + ')'); }
      catch (err) { notes.push('Google Shopping : ' + err.message); }
    }
    majQuotaSerp_(serp.cle);
  }

  if (modelesRecherche_().length) { // seulement le jour ou la veille a trouve une recherche Google gratuite
    try {
      var g = rechercheGemini_(produit, pays);
      cands = cands.concat(g.articles);
      sources.push('Recherche Gemini (' + g.articles.length + ')');
      if (g.note) notes.push(g.note);
    } catch (err) { notes.push('Recherche Gemini : ' + err.message); }
  }

  cands = dedoublonne_(cands, produit);
  var v = verifierPages_(cands);
  if (v.ecartes) notes.push(v.ecartes + ' article(s) propose(s) par l\'IA ecarte(s) : page introuvable.');
  cands = v.candidats.slice(0, CANDIDATS_MAX);
  if (!cands.length) throw new Error('aucun article similaire trouve' + (notes.length ? ' (' + notes.join(' ') + ')' : ''));
  return {candidats: cands, notes: notes, sources: sources};
}

function serpDispo_() {
  var sp = PropertiesService.getScriptProperties(), cle = sp.getProperty('SERPAPI_KEY');
  if (!cle) return {cle: ''};
  var reste = Number(sp.getProperty('SERP_RESTE')), quand = Number(sp.getProperty('SERP_RESTE_T') || 0);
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
      sp.setProperty('SERP_RESTE', String(reste));
      sp.setProperty('SERP_RESTE_T', String(Date.now()));
      if (a.searches_per_month) sp.setProperty('SERP_MOIS', String(a.searches_per_month));
      return reste;
    }
  } catch (err) {}
  return -1;
}
function serpApi_(cle, params) {
  params.api_key = cle;
  var qs = Object.keys(params).map(function (k) { return k + '=' + encodeURIComponent(params[k]); }).join('&');
  var rep = UrlFetchApp.fetch('https://serpapi.com/search.json?' + qs, {muteHttpExceptions: true});
  var o = {};
  try { o = JSON.parse(rep.getContentText() || '{}'); } catch (err) {}
  if (rep.getResponseCode() === 401) throw new Error('cle SerpApi refusee');
  if (rep.getResponseCode() === 429) throw new Error('quota SerpApi atteint');
  if (o.error && !/hasn't returned any results|no results/i.test(o.error)) throw new Error(String(o.error).slice(0, 140));
  if (rep.getResponseCode() !== 200 && !o.error) throw new Error('HTTP ' + rep.getResponseCode());
  return o;
}
function lens_(cle, imgUrl, pays) {
  var o = serpApi_(cle, {engine: 'google_lens', type: 'visual_matches', url: imgUrl, hl: 'fr', country: pays});
  return (o.visual_matches || []).slice(0, 24).map(function (m) {
    var pr = m.price || {};
    return cand_({titre: m.title, marchand: m.source, url: m.link, image: m.thumbnail || m.image,
      prix: pr.extracted_value, devise: pr.currency, origine: 'lens', enStock: m.in_stock});
  }).filter(function (c) { return c.url && c.titre; });
}
function shopping_(cle, produit, pays) {
  var q = (produit.requete + (produit.genre === 'femme' || produit.genre === 'homme' ? ' ' + produit.genre : '')).trim();
  var params = {engine: 'google_shopping', q: q, gl: pays, hl: 'fr'};
  if (produit.prix > 0 && produit.devise === 'EUR') params.max_price = Math.ceil(produit.prix * 1.05);
  var o = serpApi_(cle, params);
  return (o.shopping_results || []).slice(0, 30).map(function (m) {
    var occasion = JSON.stringify(m.extensions || []).match(/occasion|reconditionn|second/i) || m.second_hand_condition;
    return cand_({titre: m.title, marchand: m.source, url: m.link || m.product_link, image: m.thumbnail,
      prix: m.extracted_price, devise: 'EUR', origine: 'shopping', prixVerifie: m.extracted_price > 0,
      note: occasion ? 'occasion' : '', avis: m.rating ? m.rating + '/5 (' + (m.reviews || 0) + ' avis)' : ''});
  }).filter(function (c) { return c.url && c.titre; });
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

function cand_(o) {
  var s = function (v, n) { return String(v == null ? '' : v).trim().slice(0, n); };
  var prix = Number(o.prix);
  return {
    titre: s(o.titre, 160), marque: s(o.marque, 60), marchand: s(o.marchand, 60),
    url: urlPropre_(o.url) || '', image: urlPropre_(o.image) || '',
    prix: prix > 0 ? Math.round(prix * 100) / 100 : 0, devise: s(o.devise || 'EUR', 3).toUpperCase().replace('€', 'EUR'),
    prixVerifie: !!o.prixVerifie, origine: o.origine, composition: s(o.composition, 160),
    raisonIa: s(o.raisonIa, 200), note: s(o.note, 40), avis: s(o.avis, 40), enStock: o.enStock !== false
  };
}
function dedoublonne_(cands, produit) {
  var vus = {}, out = [], hoteDepart = hote_(produit.url);
  cands.forEach(function (c) {
    if (hoteDepart && hote_(c.url) === hoteDepart && produit.url && c.url.split('?')[0] === produit.url.split('?')[0]) return;
    var k1 = c.url.split('#')[0].replace(/\?.*$/, ''), k2 = norm_(c.marchand || hote_(c.url)) + '|' + norm_(c.titre).slice(0, 50);
    if (vus[k1] || vus[k2]) return;
    vus[k1] = vus[k2] = true;
    out.push(c);
  });
  return out;
}

// Ouvre les pages des candidats sans prix sur ou proposes par l'IA : lien mort -> ecarte (IA), prix et
// image lus dans les donnees structurees de la page quand elle se laisse lire.
function verifierPages_(cands) {
  var aVerifier = [];
  cands.forEach(function (c, i) {
    if (c.origine === 'ia' || (!c.prixVerifie && c.origine !== 'shopping')) aVerifier.push(i);
  });
  aVerifier = aVerifier.slice(0, VERIF_MAX);
  var reps = fetchTous_(aVerifier.map(function (i) { return cands[i].url; }));
  var morts = {};
  aVerifier.forEach(function (i, k) {
    var c = cands[i], r = reps[k];
    if (!r) { c.lienVerifie = false; return; }
    if (r.code === 404 || r.code === 410 || r.code === -1) { if (c.origine === 'ia') morts[i] = true; return; }
    if (r.code >= 400) { c.lienVerifie = false; return; } // site ferme aux robots : on garde, non verifie
    c.lienVerifie = true;
    var inf = infosPage_(r.html);
    if (inf.prix > 0) { c.prix = inf.prix; c.devise = inf.devise || c.devise; c.prixVerifie = true; }
    if (!c.image && inf.image) c.image = inf.image;
    if (!c.marque && inf.marque) c.marque = inf.marque;
    if (!c.composition && inf.matiere) c.composition = inf.matiere;
    if (!c.composition) { var m = compositionTexte_(inf.texte); if (m) c.composition = m; }
    if (inf.rupture) c.enStock = false;
  });
  var gardes = cands.filter(function (c, i) { return !morts[i]; });
  return {candidats: gardes, ecartes: Object.keys(morts).length};
}
function fetchTous_(urls) {
  if (!urls.length) return [];
  var req = urls.map(function (u) {
    return {url: u, muteHttpExceptions: true, followRedirects: true,
      headers: {'User-Agent': UA, 'Accept-Language': 'fr-FR,fr;q=0.9,en;q=0.6'}};
  });
  var lit = function (rep) {
    var code = rep.getResponseCode();
    return {code: code, html: code < 400 ? String(rep.getContentText() || '').slice(0, 600000) : ''};
  };
  try {
    return UrlFetchApp.fetchAll(req).map(lit);
  } catch (err) {
    // une adresse introuvable fait echouer tout le lot : une par une
    return req.map(function (q) {
      try { return lit(UrlFetchApp.fetch(q.url, q)); } catch (e2) { return {code: -1, html: ''}; }
    });
  }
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
        garder: {type: 'boolean', description: 'false si autre type d\'article, genre incompatible, accessoire, lot, ou le meme article que la reference'},
        similarite: {type: 'integer', description: '0 a 10 : ressemblance visuelle et de style avec la reference'},
        qualite: {type: 'integer', description: '0 a 10 : qualite probable (matiere, fabrication, reputation de la marque)'},
        qualiteConnue: {type: 'boolean', description: 'true si la composition est connue, false si la note repose sur la marque seule'},
        raison: {type: 'string', description: 'Une phrase courte : ce qui ressemble, ce qui differe, la qualite'}
      },
      required: ['i', 'marque', 'garder', 'similarite', 'qualite', 'qualiteConnue', 'raison']
    }},
    conseil: {type: 'string', description: 'Deux phrases : a quoi juger la qualite de ce type d\'article'}
  },
  required: ['resultats', 'conseil']
};
var SYS_CLASSEMENT = 'Tu es un acheteur mode exigeant. Tu compares des articles candidats a un article de reference. ' +
  'Sois severe sur la ressemblance (meme type, coupe, couleur, details) et honnete sur la qualite : une composition ' +
  'connue compte plus que la reputation d\'une marque. Reponds en francais.';

function classer_(produit, recolte) {
  var cands = (recolte.candidats || []).slice(0, CANDIDATS_MAX);
  if (!cands.length) throw new Error('rien a classer');
  var liste = cands.map(function (c, i) {
    return i + '. ' + c.titre + ' | site: ' + (c.marchand || hote_(c.url)) + ' | prix: ' + (c.prix ? c.prix + ' ' + c.devise : 'inconnu') +
      (c.composition ? ' | composition: ' + c.composition : '') + (c.note ? ' | ' + c.note : '') +
      (c.raisonIa ? ' | ' + c.raisonIa : '');
  }).join('\n');
  var r = appelIA_({modeles: GEMINI_MODELES, systeme: SYS_CLASSEMENT, schema: SCHEMA_CLASSEMENT, max: 8000,
    texte: 'Article de reference :\n' + descProduit_(produit) + '\n\nCandidats :\n' + liste +
      '\n\nNote chaque candidat (un resultat par numero).'});
  var notes = {};
  ((r.json || {}).resultats || []).forEach(function (x) { if (x && x.i >= 0 && x.i < cands.length) notes[x.i] = x; });

  var res = cands.map(function (c, i) {
    var n = notes[i] || {};
    var o = JSON.parse(JSON.stringify(c));
    o.marque = String(n.marque || c.marque || '').slice(0, 60);
    o.garder = n.garder !== false && n.similarite != null;
    o.similarite = borne_(n.similarite, 0, 10);
    o.qualite = borne_(n.qualite, 0, 10);
    o.qualiteConnue = !!n.qualiteConnue;
    o.raison = String(n.raison || c.raisonIa || '').slice(0, 220);
    if (produit.prix > 0 && o.prix > 0 && o.devise === produit.devise) {
      o.economie = Math.round((produit.prix - o.prix) * 100) / 100;
      o.economiePct = Math.round(100 * (produit.prix - o.prix) / produit.prix);
    }
    return o;
  });

  var luNote = '';
  try {
    var refPrix = produit.prix > 0 ? produit.prix : 0;
    var ordre = res.filter(function (c) { return c.garder; }).sort(function (a, b) {
      var va = a.similarite + a.qualite - (refPrix && a.prix > refPrix ? 5 : 0), vb = b.similarite + b.qualite - (refPrix && b.prix > refPrix ? 5 : 0);
      return vb - va;
    });
    luNote = magasinsLu_(res, ordre) || '';
  } catch (err) { luNote = 'Magasins au Luxembourg non verifies : ' + err.message; }
  try { livraisonsLu_(res); }
  catch (err) {
    res.forEach(function (c) { c.livraison = {statut: livreLuUrl_(c.url) ? 'oui' : 'inconnu'}; });
    luNote = (luNote ? luNote + ' ' : '') + 'Livraison au Luxembourg non verifiee : ' + err.message;
  }

  var rec = {
    id: Utilities.getUuid().slice(0, 8),
    date: Utilities.formatDate(new Date(), TZ, "yyyy-MM-dd'T'HH:mm"),
    produit: produit,
    resultats: res,
    conseil: String((r.json || {}).conseil || '').slice(0, 400),
    sources: recolte.sources || [],
    notes: (recolte.notes || []).concat(luNote ? [luNote] : [])
  };
  avecDb_(function (db) {
    db.recherches.unshift(rec);
    db.recherches = db.recherches.slice(0, HISTORIQUE_MAX);
  });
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
function magasinsLu_(res, ordre) {
  var db = loadDb(), cache = db.lu || {}, maint = Date.now(), note = '', nouveau = false;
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
    nouveau = true;
  } else if (aChercher.length) {
    var serp = serpDispo_();
    if (!serp.cle) note = 'Magasins au Luxembourg non verifies (pas de cle SerpApi).';
    else {
      var budget = Math.max(0, Math.min(LU_MAPS_MAX, serp.reste >= 0 ? serp.reste - SERP_RESERVE : LU_MAPS_MAX));
      aChercher.slice(0, budget).forEach(function (nom) {
        try { cache[norm_(nom)] = luParMaps_(serp.cle, nom, maint); nouveau = true; }
        catch (err) { note = 'Google Maps : ' + err.message; }
      });
      var restent = aChercher.length - budget;
      if (restent > 0) note = (note ? note + ' ' : '') + restent + ' enseigne(s) pas encore verifiee(s) au Luxembourg (elles le seront au fil des recherches).';
      if (nouveau) majQuotaSerp_(serp.cle);
    }
  }
  if (nouveau) avecDb_(function (d) { d.lu = cache; });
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
function luParMaps_(cle, nom, t) {
  var o = serpApi_(cle, {engine: 'google_maps', type: 'search', q: nom + ' Luxembourg', ll: LU_LL, hl: 'fr'});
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
var SCHEMA_LIVRAISON = {
  type: 'object',
  properties: {marchands: {type: 'array', items: {
    type: 'object',
    properties: {n: {type: 'integer'}, livre: {type: 'string', enum: ['oui', 'non', 'inconnu']}},
    required: ['n', 'livre']
  }}},
  required: ['marchands']
};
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
function livraisonsLu_(res) {
  var db = loadDb(), cache = db.livraison || {}, maint = Date.now();
  var frais = function (e) { return e && maint - e.t < (LIVRAISON_CACHE_JOURS[e.statut] || 14) * 86400000; };
  var demandes = [], vus = {};
  res.forEach(function (c) {
    if (!c.garder || livreLuUrl_(c.url)) return;
    var k = cleMarchand_(c);
    if (!k || vus[k] || frais(cache[k])) return;
    vus[k] = true;
    var h = hote_(c.url);
    demandes.push({k: k, nom: (c.marchand || '') + (h && !/(^|\.)google\./.test(h) ? ' (' + h + ')' : '')});
  });
  demandes = demandes.slice(0, 30);
  if (demandes.length) {
    var r = appelIA_({modeles: GEMINI_MODELES, schema: SCHEMA_LIVRAISON, max: 3000,
      systeme: 'Tu connais les boutiques en ligne europeennes et les pays ou elles livrent.',
      texte: 'Pour chaque boutique ci-dessous, la boutique en ligne livre-t-elle au Grand-Duche de Luxembourg (le ' +
        'Luxembourg fait partie des pays de livraison proposes sur son site) ? Reponds « oui » seulement si tu en es sur, ' +
        '« non » si elle ne livre pas au Luxembourg, « inconnu » dans le doute ou si tu ne connais pas la boutique.\n' +
        demandes.map(function (d, i) { return i + '. ' + d.nom; }).join('\n')});
    var vu = {};
    ((r.json || {}).marchands || []).forEach(function (m) {
      var d = demandes[m.n];
      if (!d) return;
      cache[d.k] = {statut: m.livre === 'oui' ? 'probable' : m.livre === 'non' ? 'non' : 'inconnu', t: maint};
      vu[d.k] = true;
    });
    demandes.forEach(function (d) { if (!vu[d.k]) cache[d.k] = {statut: 'inconnu', t: maint}; });
    avecDb_(function (d) { d.livraison = cache; });
  }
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

  var serpCle = sp.getProperty('SERPAPI_KEY'), reste = -1;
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
  var s = sp.getProperty('SERPAPI_KEY');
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
function requeteGemini_(cle, modele, q) {
  var payload = {model: modele, input: q.entree, store: false};
  if (q.systeme) payload.system_instruction = q.systeme;
  if (q.outils) payload.tools = q.outils;
  if (q.schema) payload.response_format = {type: 'text', mime_type: 'application/json', schema: schemaGemini_(q.schema)};
  var gc = {max_output_tokens: q.max || 4000};
  if (/^gemini-3/.test(modele)) gc.thinking_level = /lite$/.test(modele) ? 'minimal' : 'low';
  payload.generation_config = gc;
  var t0 = Date.now(), rep;
  try {
    rep = UrlFetchApp.fetch('https://generativelanguage.googleapis.com/v1beta/interactions', {
      method: 'post', contentType: 'application/json', muteHttpExceptions: true,
      headers: {'x-goog-api-key': cle, 'Api-Revision': '2026-05-20'},
      payload: JSON.stringify(payload)
    });
  } catch (err) {
    return {code: 0, corps: {}, brut: '', ms: Date.now() - t0, msg: String(err.message || err).slice(0, 160)};
  }
  var brut = rep.getContentText() || '', corps = {};
  try { corps = JSON.parse(brut || '{}'); } catch (e) {}
  if (Array.isArray(corps)) corps = corps[0] || {};
  return {code: rep.getResponseCode(), corps: corps, brut: brut, ms: Date.now() - t0,
    msg: corps.error && corps.error.message ? String(corps.error.message).slice(0, 160) : ''};
}
// o : {modeles, systeme, texte, image:{data,type}, outils, schema, max}
function appelIA_(o) {
  var cle = PropertiesService.getScriptProperties().getProperty('GEMINI_API_KEY');
  if (!cle) throw new Error('IA non configuree (cle GEMINI_API_KEY absente du script)');
  var entree = [];
  if (o.image) entree.push({type: 'image', data: o.image.data, mime_type: o.image.type});
  entree.push({type: 'text', text: o.texte});
  var trace = [], quota = 0, sature = 0;
  for (var tour = 0; tour < 2; tour++) {
    if (tour) Utilities.sleep(2000);
    for (var i = 0; i < o.modeles.length; i++) {
      var m = o.modeles[i];
      var r = requeteGemini_(cle, m, {entree: entree, systeme: o.systeme, outils: o.outils, schema: o.schema, max: o.max});
      var code = r.code;
      trace.push(m.replace('gemini-', '') + ' ' + code);
      if (code === 404) continue;
      if (code === 429) { quota++; continue; }
      if (code === 503 || code === 500 || code === 0) { sature++; continue; }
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
    if (!sature) break;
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
function lirePage_(url) {
  try {
    var rep = UrlFetchApp.fetch(url, {muteHttpExceptions: true, followRedirects: true,
      headers: {'User-Agent': UA, 'Accept-Language': 'fr-FR,fr;q=0.9,en;q=0.6'}});
    var code = rep.getResponseCode();
    return {ok: code < 400, code: code, html: code < 400 ? String(rep.getContentText() || '').slice(0, 800000) : ''};
  } catch (err) {
    return {ok: false, code: -1, html: ''};
  }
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
    'Type : ' + (p.categorie || '?') + (p.genre ? ' (' + p.genre + ')' : ''),
    p.couleur ? 'Couleur : ' + p.couleur : '',
    p.coupe ? 'Coupe : ' + p.coupe : '',
    p.composition ? 'Composition : ' + p.composition : '',
    p.prix ? 'Prix : ' + p.prix + ' ' + (p.devise || 'EUR') : 'Prix inconnu',
    p.details && p.details.length ? 'Details : ' + p.details.join(' ; ') : '',
    p.qualite ? 'Qualite : ' + p.qualite : ''
  ].filter(String).join('\n');
}
function urlPropre_(u) {
  u = String(u || '').trim().replace(/[)\].,;]+$/, '');
  return /^https?:\/\/[^\s/$.?#][^\s]*$/i.test(u) ? u.slice(0, 1000) : '';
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
  if (n >= RECHERCHES_MAX_JOUR) throw new Error('limite de ' + RECHERCHES_MAX_JOUR + ' recherches par jour atteinte');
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
  lock.waitLock(20000);
  try {
    var db = loadDb();
    fn(db);
    getDbFile().setContent(JSON.stringify(db));
  } finally {
    lock.releaseLock();
  }
}
