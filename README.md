# Sosie

PWA qui, à partir d'un vêtement (lien, photo ou description), trouve des **dupes moins chers ou de
meilleur rapport qualité/prix**, en signalant les enseignes présentes ou qui livrent au **Luxembourg**.

Page unique `index.html` (sans build, `sw.js` + manifest) ; backend Google Apps Script en JSON
(`{key, fn, args}` → `{result}` / `{error}`), clé transmise une fois via `#k=` ; données dans Drive
`Sosie/db.json` (historique, cache magasins, veille).

## Recherche

1. `analyser` : lit la fiche (schema.org / Open Graph, sinon Gemini `url_context`) ou la photo ;
   Gemini en tire type, couleur, matière, détails et une requête sans marque.
2. `trouver` : Google Lens (pièce + photo entière), Google Shopping (plafonné au prix, élargi par
   paliers si < 20 articles), recherche Google ciblée si une marque probable ressort ; Gemini note
   ressemblance et qualité, repère le modèle original et les boutiques suspectes ; Google Maps dit
   quelles enseignes ont un magasin au Luxembourg (cache 6 à 12 mois).
3. **Mode tenue** (photo seule) : chaque pièce repérée est découpée puis cherchée ; visages floutés.

Moteurs gratuits : SerpApi (250 requêtes/mois, 2 par recherche, 1 par pièce de tenue) + API Gemini gratuite + Brave Search
Google Cloud Vision Web Detection (`VISION_API_KEY`, 1000 gratuites/mois, plafonné à 900 ;
photo exacte → original) + Brave (`BRAVE_API_KEY`, crédit offert ~1000/mois, plafonné à 450 par mois civil dans le code ; relais quand SerpApi est vide).
`veilleMensuelle` (1er du mois) vérifie les modèles, le quota, les nouveautés, et bascule sur la
recherche Google de Gemini le jour où elle devient gratuite.

## Déploiement

1. Projet Apps Script avec `apps-script/Code.gs` ; propriétés `API_KEY` (secret), `GEMINI_API_KEY`,
   `SERPAPI_KEY`.
2. Exécuter `installer` (autorisations + veille), `testCles` pour vérifier les clés.
3. Déployer en application Web (exécuter en tant que moi, accès tout le monde) ; URL `/exec` dans
   `EXEC` de `index.html`. Mises à jour : `clasp push` + `clasp redeploy <id>`.
4. GitHub Pages sur `main` ; ouvrir `https://<compte>.github.io/sosie/#k=CLE` puis l'ajouter à
   l'écran d'accueil. Raccourci iOS de partage : ouvrir `…/sosie/?u=` + l'URL reçue.

## Développement

- `node tools/banc.js` : tests du backend sans réseau.
- `node tools/apercu.js` : aperçu sur http://localhost:8765/.
- `node tools/icones.js` : icônes.
