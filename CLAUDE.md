# Sosie — notes pour Claude

Réponses en français, courtes. Ne lire que les fonctions utiles de `Code.gs` (90 Ko) : `Grep` d'abord.

## Fichiers
- `index.html` : PWA entière (SEUILS d'affichage, filtres, mode tenue, floutage visages).
- `apps-script/Code.gs` : backend. `VERSION` à changer à chaque déploiement.
- `tools/banc.js` : `node tools/banc.js`, tests sans réseau. Doit rester vert.
- `tools/apercu.js` : aperçu local http://localhost:8765/.

## Déployer (autorisé sans demander)
```
cd apps-script && clasp push -f && clasp redeploy AKfycbyjXUAxr4QQlSnfFzsppL2rU_DzT8g4nwcwp9EN2h6nqlFmCZGF99qUWw1tL0AmCbU -d "<version>"
```
Puis commit + push de la page. Logs réels : `clasp logs --simplified` (en retard, lignes `[sosie] RECHERCHE / MANCHES`).

## Pipeline `trouver`
Vision Web Detection (photo exacte + indices, `VISION_API_KEY`, 900/mois) → SerpApi si quota, 2 crédits max (photo : Lens + Shopping ; texte : 2 Shopping ; pièce de tenue : Lens seul ; Lens exact seulement sans clé Vision) → Lens de secours SearchApi (`SEARCHAPI_KEY`, compteur total `LENS2_N` ≤ 100) si Lens SerpApi en erreur/vide/sans quota → `marqueProbable_` (marque + requête tirée des titres) → Brave (`BRAVE_API_KEY`, 450/mois civil, 3 requêtes : requête web + images (titres/requete2) + marque entre guillemets) → `dedoublonne_` → `ordonne_` → 48 max → `classer_` (similarite, memeArticle, suspect, liste, presse) → `sansDoublons_` → magasins LU.

Un compte SerpApi par personne (choix du user 03/12) : l'appareil envoie `compte` (réglage Moi / Ma fille) ; compte 2 = `SERPAPI_KEY_2`, `SERP_RESTE_2`… (`pS_`). Jamais de bascule d'un compte à l'autre.

Original : même marque + `memeArticle` (ou page du site de la marque, similarité ≥ 8) ; sans marque connue, seulement page exacte. `suspect` → jamais original.

## Pièges
- Patchs Python avec `\` ou `'` JS : script raw-string dans le scratchpad, pas de heredoc.
- Banc : comparer des tableaux avec `join` (realms différents).
- Pas de données perso dans git.
