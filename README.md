# Mur de messages

Un mur partagé de messages quotidiens, servi par Express et stocké dans SQLite/libSQL. Chaque navigateur reçoit automatiquement un pseudo aléatoire réservé sur le serveur.

Les fichiers initiaux sont conservés dans [`legacy/`](legacy/) à titre d’archive. La version maintenue est à la racine.

## Démarrage local

Prérequis : Node.js 20 ou supérieur.

```sh
npm ci
npm start
```

Ouvre ensuite [http://localhost:3001](http://localhost:3001). En local, la base est créée dans `data/messages.db`. `npm run dev` redémarre le serveur lorsque le code change.

Variables facultatives : `PORT` (port HTTP), `DATA_DIR` (dossier SQLite, `./data` par défaut), `DB_PATH` (chemin SQLite direct), `TRUST_PROXY=1` (un proxy inverse de confiance) et `WALL_TIME_ZONE` (fuseau qui détermine la date du mur, `Europe/Paris` par défaut). Pour utiliser Turso en local, définir aussi `TURSO_DATABASE_URL` et `TURSO_AUTH_TOKEN`.

## Modération privée

Les visiteurs ne peuvent modifier ni supprimer aucun message. L’administration reste invisible depuis le mur public et n’est activée que si les trois variables suivantes existent : `ADMIN_PANEL_PATH` (chemin non devinable, par exemple `panel-` suivi de 32 octets aléatoires en hexadécimal), `ADMIN_PASSWORD` (au moins 24 caractères) et `ADMIN_SESSION_SECRET` (au moins 32 caractères). Configure-les comme variables **Secret** dans Vercel, sur Production et Preview. L’adresse privée est `https://<domaine>/<ADMIN_PANEL_PATH>`; garde-la avec le code d’accès dans un gestionnaire de mots de passe.

L’admin peut modifier le texte de tout message, le retirer du mur ou le restaurer. Le retrait est réversible : le message reste dans la base et n’est plus visible publiquement. Les changements sont autorisés côté serveur uniquement après ouverture d’une session admin HTTP-only, limitée à 12 heures et protégée contre les requêtes intersites. Sans configuration admin, le panneau et ses routes n’existent pas.

## Déployer sur Vercel

1. Importe le dépôt `gnansounoutresor-design/mur-de-message` dans Vercel.
2. Dans Vercel Marketplace, ajoute Turso à ce projet. L’intégration fournit `TURSO_DATABASE_URL` et `TURSO_AUTH_TOKEN`.
3. Déploie la branche `main`. Vercel détecte Express depuis `server.js`; les fichiers de `public/` sont servis comme assets statiques.
4. Configure `WALL_TIME_ZONE` si le mur doit changer de jour dans un autre fuseau.

En production, l’application refuse de démarrer sans les deux variables Turso, plutôt que d’écrire les messages sur le système de fichiers éphémère d’une fonction.

## Fonctionnement

- Le serveur crée un pseudo inédit, par exemple `Renard-A13F9C`, au premier passage du navigateur. Il reste le même au rechargement et sur les murs suivants.
- Une autre session de navigateur reçoit son propre pseudo. Aucun compte ni mot de passe n’est requis.
- Le mur du jour s’ouvre automatiquement à minuit dans le fuseau configuré. Le sélecteur de date permet de relire une archive; les archives sont en lecture seule.
- Tous les messages sont conservés dans la même base. Chaque chargement renvoie au plus 30 messages; le bouton « Charger les messages précédents » parcourt le reste par pages.
- Les pseudos sont uniques dans la base, sans distinction entre majuscules et minuscules. L’identifiant secret du navigateur est conservé localement; le serveur n’en stocke que l’empreinte.
- Les messages sont validés sur le serveur et ne peuvent pas être modifiés ou supprimés par les visiteurs. Les réactions sont limitées à une par navigateur et par message.

Vider les données du navigateur crée un nouveau pseudo. Le pseudo n’est pas une identité vérifiée et ne se récupère pas sur un autre appareil : cela garde le parcours simple, sans compte visiteur.

## API

| Méthode | Route | Description |
| --- | --- | --- |
| `GET` | `/api/health` | État du service et de la base |
| `POST` | `/api/session` | Crée ou retrouve le pseudo à partir de `X-Visitor-Token` |
| `GET` | `/api/walls` | Date actuelle du mur et fuseau configuré |
| `GET` | `/api/messages?date=YYYY-MM-DD&limit=30&cursor=…` | Page d’un mur, au plus 50 messages |
| `POST` | `/api/messages` | Crée `{ "text": "…" }` sous le pseudo du navigateur |
| `POST` | `/api/messages/:id/like` | Réagit au message avec `X-Visitor-Token` |
| `GET` | `/<ADMIN_PANEL_PATH>/api/messages?date=YYYY-MM-DD` | Liste privée des messages du jour, y compris ceux retirés |
| `PATCH` | `/<ADMIN_PANEL_PATH>/api/messages/:id` | Modifie le texte d’un message (admin seulement) |
| `DELETE` | `/<ADMIN_PANEL_PATH>/api/messages/:id` | Retire un message du mur (admin seulement, réversible) |
| `POST` | `/<ADMIN_PANEL_PATH>/api/messages/:id` | Restaure un message retiré (admin seulement) |

Le serveur héberge aussi le frontend sur la même origine. Il limite la taille des requêtes et les écritures par adresse IP, et ajoute des en-têtes de sécurité.

## Limites

Les pseudos ne représentent pas des personnes vérifiées : un autre navigateur obtient un autre pseudo. La limitation de débit actuelle est en mémoire et se réinitialise au redémarrage; pour une forte fréquentation, utiliser un limiteur partagé. Prévoir une sauvegarde Turso et une modération avant une ouverture publique à grande échelle.
