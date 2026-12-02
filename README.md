# Sosie

PWA qui, à partir d'un vêtement (lien de la fiche, photo/capture ou description), trouve des
articles **similaires moins chers ou de meilleur rapport qualité/prix**, et signale les enseignes
qui ont un **magasin physique au Luxembourg**.

Même modèle technique que `coach-nutrition` : page unique `index.html` (sans build), PWA
installable (`sw.js` + manifest), backend Google Apps Script appelé en JSON
(`{key, fn, args}` → `{result}` ou `{error}`), clé d'accès transmise une fois via `#k=`.
Données dans Drive `Sosie/db.json` (historique des recherches, cache des magasins au Luxembourg,
dernière veille).

## Comment ça cherche

Une recherche = 2 appels : `analyser` (la fiche de départ s'affiche tout de suite), puis `trouver`
(étapes 2 et 3 ci-dessous en un seul appel : une lecture et une écriture Drive, Lens + Shopping en
parallèle, Google Maps en parallèle, un seul appel Gemini qui note les articles ET dit si chaque site
livre au Luxembourg). Un lien déjà cherché il y a moins de 7 jours se rouvre instantanément depuis
l'historique, sans crédit (bouton « Relancer la recherche » pour forcer).

1. **`analyser`** — lit la fiche produit (données structurées schema.org / Open Graph + texte de la
   page). Si le site refuse les robots, Gemini lit la page lui-même (outil `url_context`, gratuit).
   Gemini 3 Flash (gratuit) en tire : type, coupe, couleur, composition, détails, ce qui fait la
   qualité, et une requête Google Shopping sans la marque. Prix, marque et image viennent de la page
   quand elle les donne (jamais inventés par l'IA).
2. **`chercher`** — sources :
   - **Google Lens** (SerpApi) sur l'image de l'article ou ta photo → articles visuellement proches ;
   - **Google Shopping** (SerpApi), plafonné au prix de départ ;
   - **Recherche Google par Gemini** : seulement le jour où la veille la trouve gratuite (voir plus bas).
   Les pages des articles sans prix sûr sont ouvertes : lien mort → écarté, prix et composition
   relus sur la page quand elle se laisse lire (sinon « prix à vérifier »).
3. **`classer`** — Gemini note chaque article (ressemblance /10, qualité /10, composition connue ou
   non) et écarte les autres types d'articles. Puis **Google Maps** (SerpApi) dit quelles enseignes
   ont un magasin au Luxembourg : une requête par enseigne inconnue, 3 au plus par recherche (les
   mieux placées), résultat gardé 1 an si magasin trouvé, 6 mois sinon, variantes reconnues
   (« Zara Woman » réutilise « Zara »). Les grandes enseignes reviennent souvent : le coût baisse
   au fil des recherches. Un lieu compte s'il est dans le cadre GPS du Grand-Duché (les adresses
   luxembourgeoises ne disent pas toujours « Luxembourg »).
   **Livraison au Luxembourg** (compte aussi comme « Luxembourg », choix du 01/12) : sûre si le lien
   est un site luxembourgeois (`.lu`, `/lu/`, `/fr-lu/`, `fr_lu`...) ; sinon Gemini donne son avis sur
   le marchand (« à confirmer » dans l'app, « inconnu » dans le doute), gardé 3 mois.

**Assouplissement si besoin** : les critères stricts d'abord (requête précise, prix plafonné). S'ils
donnent moins de 20 articles, Google Shopping est relancé par paliers de plus en plus larges (même
requête sans plafond de prix, puis type + couleur, puis type seul ; 1 crédit par palier, 3 au plus).
À l'affichage, si moins de 3 articles passent le seuil de ressemblance (6/10), il descend à 4 puis
à 0, avec un bandeau « voici ceux qui ressemblent le plus malgré tout ».

**Mode tenue** (photo seule, sans lien ni texte) : Gemini repère chaque pièce visible (vêtements,
chaussures, sac, accessoires) et son cadre ; l'app découpe la photo, tu coches les pièces voulues,
puis une recherche part par pièce, l'une après l'autre (2 à 5 crédits SerpApi chacune). Résultats
en onglets par pièce ; chaque pièce va dans l'historique. « Chercher la photo comme un seul
article » garde l'ancien comportement. Le repérage est gratuit et ne compte pas dans les 25
recherches du jour.

**Ergonomie (02/12, public ado)** : grille de grandes photos (fiche détaillée au toucher : économie
en euros, avis, magasin ou livraison au Luxembourg, taille à vérifier, « Voir sur … », coup de cœur,
envoyer), filtres « 💸 Bon plan / 🏷️ Moins cher / 🇱🇺 Près de moi / ♻️ Seconde main / Tout »,
budget max (plafond Google Shopping jamais assoupli + filtre d'affichage), coups de cœur et
préférences (rayon, taille, budget) gardés sur l'appareil, introduction en 3 écrans, mode sombre,
détails techniques repliés, SafeSearch sur Lens et Shopping. **Visages** : repérés par Gemini et
floutés en mosaïque par l'app avant toute recherche (Gemini voit la photo une fois pour ce repérage).

Filtres dans l'app : **meilleur rapport qualité/prix** (60 % qualité + 40 % ressemblance, rapporté
au prix), **moins cher**, **au Luxembourg**, **tout**.

### Pourquoi ces moteurs (01/12/2026)

- La recherche Google de Gemini **n'est pas gratuite** sur notre clé (testé le 01/12/2026) :
  Gemini 3 → 429 « quota 0 » (Google l'a confirmé le 07/08/2026), Gemini 2.5 / 2.0 → 404 « no
  longer available to new users ». La lecture de page (`url_context`) et le classement, eux,
  restent gratuits.
- SerpApi gratuit : 250 requêtes/mois, sans carte bancaire. Une recherche en consomme 2
  (Lens + Shopping) + 0 à 3 (Google Maps pour les enseignes pas encore connues), soit 50 à 120
  recherches/mois. Les résultats en cache (même requête dans l'heure) sont gratuits. La veille en
  consomme 2 par mois.
- Google Shopping n'existe pas pour le Luxembourg : on cherche dans un pays voisin qui livre ici
  (France par défaut, réglable).

## Veille technologique

Fonction `veilleMensuelle`, déclenchée le 1er de chaque mois à 9 h (et bouton dans Réglages) :

- teste si un modèle **Gemini 3** accepte désormais la recherche Google gratuitement → si oui, l'app
  **bascule seule** dessus (propriété `RECHERCHE_G3`) et le signale ;
- vérifie que les modèles Gemini utilisés répondent encore (alerte sinon) ;
- relève le quota SerpApi restant ;
- cherche les nouveautés du mois (2 recherches Google via SerpApi, résumées par Gemini) : offre
  gratuite de l'API Gemini, API gratuites de recherche visuelle de produits ou de comparaison de
  prix, offre gratuite de SerpApi.

Le résultat s'affiche dans Réglages ; une pastille sur l'onglet signale une veille non lue.

## Déploiement

1. **Apps Script** : sur [script.google.com](https://script.google.com), nouveau projet, coller
   [`apps-script/Code.gs`](apps-script/Code.gs).
2. *Paramètres du projet → Propriétés du script* :
   - `API_KEY` : une valeur secrète générée aléatoirement (la clé de `#k=`, jamais dans ce dépôt) ;
   - `GEMINI_API_KEY` : clé [Google AI Studio](https://aistudio.google.com/apikey) (la même que
     Coach Nutrition convient) ;
   - `SERPAPI_KEY` : clé du compte gratuit [SerpApi](https://serpapi.com/users/sign_up) (facultative).
3. Choisir la fonction **`installer`** en haut de l'éditeur → **Exécuter** → accepter les
   autorisations (Drive, requêtes externes, déclencheurs). Elle crée la veille mensuelle et lance
   une première veille. `testCles` vérifie les clés sans les afficher.
4. *Déployer → Nouveau déploiement → Application Web* : exécuter en tant que *Moi*, accès
   *Tout le monde*. Copier l'URL `/exec` dans `EXEC` de [`index.html`](index.html).
5. Pousser sur GitHub et activer **GitHub Pages** (branche `main`, racine).
6. Ouvrir `https://<compte>.github.io/sosie/#k=VOTRE_CLE` une fois sur chaque appareil, puis
   « Ajouter à l'écran d'accueil ».

Mise à jour du script : coller le nouveau `Code.gs`, puis *Déployer → Gérer les déploiements →
crayon → Nouvelle version* (l'URL `/exec` ne change pas).

### Depuis la feuille de partage de l'iPhone

Raccourci iOS : *Recevoir les URL de la feuille de partage* → *Ouvrir l'URL*
`https://<compte>.github.io/sosie/?u=` + l'URL reçue. Sosie s'ouvre et lance la recherche.

## Développement

- `node tools/banc.js` : banc de test du backend (stubs Apps Script, réponses Gemini/SerpApi
  simulées, aucun appel réseau). À relancer à chaque modification de `Code.gs`.
- `node tools/apercu.js` : aperçu de la page sur http://localhost:8765/ avec des données fictives.
- `node tools/icones.js` : régénère les icônes.

Non testé en réel à la création (01/12/2026) : les appels Gemini et SerpApi n'ont tourné que sur
réponses simulées. Points à surveiller au premier essai : la lecture de page par Gemini
(`url_context`) quand le site refuse les robots, Google Maps (forme des adresses luxembourgeoises),
et la lecture par Google Lens d'une photo partagée depuis Drive (`drive.google.com/uc?export=view`).
