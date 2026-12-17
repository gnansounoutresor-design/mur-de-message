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

### Mises à jour en temps réel

Le site utilise Supabase Realtime comme canal de notification et garde Turso comme base des messages. Après une publication, un « j’aime » ou une action de modération, le serveur envoie seulement un signal avec le mur concerné et l’heure du changement ; chaque navigateur recharge ensuite les modifications depuis Turso. Le texte et le pseudo des messages ne sont pas envoyés à Realtime. Les navigateurs utilisent un WebSocket et vérifient aussi périodiquement la base pour rattraper un événement manqué : toutes les 10 secondes si le WebSocket est connecté, ou toutes les 2 secondes si la connexion échoue.

Pour activer le WebSocket :

1. Dans les variables Vercel, configure `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY` et `SUPABASE_SECRET_KEY`. La clé publishable peut être lue par le navigateur ; la clé secrète doit rester une variable Secret côté serveur.
2. Exécute [`supabase/realtime-policies.sql`](supabase/realtime-policies.sql) une fois dans le SQL Editor Supabase. Cette politique n’autorise les visiteurs qu’à écouter les notifications des murs, sans droit d’en publier.
3. Dans les réglages Supabase Realtime, désactive **Allow public access to channels** pour n’accepter que ces salons privés.
4. Redéploie le site. `/api/realtime-config` indiquera au navigateur si le canal peut être activé.

Les clés de Supabase ne sont pas nécessaires en local : l’application revient automatiquement au rafraîchissement de secours. Ne place jamais `SUPABASE_SECRET_KEY` dans le navigateur, un fichier suivi par Git ou un message de chat.

## Modération privée

Les visiteurs ne peuvent modifier ni supprimer aucun message. L’administration reste invisible depuis le mur public et n’est activée que si les trois variables suivantes existent : `ADMIN_PANEL_PATH` (chemin non devinable, par exemple `panel-` suivi de 32 octets aléatoires en hexadécimal), `ADMIN_PASSWORD` (au moins 20 caractères) et `ADMIN_SESSION_SECRET` (au moins 32 caractères). Configure-les comme variables **Secret** dans Vercel, sur Production et Preview. L’adresse privée est `https://<domaine>/<ADMIN_PANEL_PATH>`; garde-la avec le code d’accès dans un gestionnaire de mots de passe.

L’admin peut modifier le texte de tout message, le retirer du mur ou le restaurer. Le retrait est réversible : le message reste dans la base et n’est plus visible publiquement. Il dispose aussi d’une file de signalements (classer sans suite ou retirer), de statistiques, d’un journal d’actions et d’un filtre de mots configurable. Les changements sont autorisés côté serveur uniquement après ouverture d’une session admin HTTP-only, limitée à 12 heures et protégée contre les requêtes intersites. Sans configuration admin, le panneau et ses routes n’existent pas.

## Demandes de murs personnels

Le lien « Créer un mur » ouvre un formulaire court sans e-mail : nom, occasion et durée. Le site propose un thème adapté, puis remet un code et un lien de suivi permanent (le suivi ne dépend pas de la session ni du navigateur). L’admin peut approuver ou refuser la demande. Dès l’approbation, un mur est créé automatiquement avec le thème proposé ; le détenteur du code ouvre le lien de configuration pour ajuster le nom, les couleurs, la typographie et le décor. Il obtient ensuite un lien public partageable. Les invités peuvent publier et réagir avec leur pseudo habituel. Seul l’admin peut modifier ou retirer les messages ; il peut suspendre un mur. Le code ne doit pas être partagé : le lien public est différent. La durée choisie ferme automatiquement le mur à son échéance; les demandes sont purgées après 12 mois.

## Déployer sur Vercel

1. Importe le dépôt `gnansounoutresor-design/mur-de-message` dans Vercel.
2. Dans Vercel Marketplace, ajoute Turso à ce projet. L’intégration fournit `TURSO_DATABASE_URL` et `TURSO_AUTH_TOKEN`.
3. Déploie la branche `main`. Vercel détecte Express depuis `server.js`; les fichiers de `public/` sont servis comme assets statiques.
4. Configure `WALL_TIME_ZONE` si le mur doit changer de jour dans un autre fuseau.

En production, l’application refuse de démarrer sans les deux variables Turso, plutôt que d’écrire les messages sur le système de fichiers éphémère d’une fonction.

### Façade Cloudflare (migration sans interruption)

Le fichier `cloudflare/worker.js` permet d’exposer le site derrière Cloudflare tout en conservant Vercel comme origine et Turso comme base de données. Il ne duplique ni ne déplace aucune donnée. Pour le publier avec Wrangler :

```sh
npx wrangler login
npx wrangler deploy
```

Le domaine personnalisé se rattache ensuite à `mur-message-edge` dans Cloudflare. La variable `ORIGIN_URL` reste `https://mur-message.vercel.app` tant que le backend n’a pas été réécrit pour Workers. Cette étape est réversible : retirer la route Cloudflare suffit à revenir directement sur Vercel.

## Fonctionnement

- Le serveur attribue un pseudo aléatoire unique au navigateur, puis le renouvelle à chaque rechargement et après chaque publication réussie. Chaque message conserve le pseudo utilisé au moment de son envoi.
- Une autre session de navigateur reçoit son propre pseudo. Aucun compte ni mot de passe n’est requis.
- Le mur du jour s’ouvre automatiquement à minuit dans le fuseau configuré. Le sélecteur de date permet de relire une archive; les archives sont en lecture seule.
- Le mur général applique automatiquement un thème de saison ou de fête (hiver, Ramadan, printemps, Octobre rose, Halloween, Movember, Noël, etc.). L’admin peut repasser en automatique ou forcer l’un des thèmes depuis son panneau privé; la mise à jour est propagée au mur ouvert.
- Les messages du mur quotidien et des murs personnels sont conservés dans la même base, isolés par mur. Chaque chargement renvoie au plus 30 messages ; les messages de moins de deux heures restent chronologiques, puis les plus anciens sont triés par réactions et par date. Le bouton « Charger les messages précédents » parcourt le reste avec un curseur sans charger tout l’historique.
- Les visiteurs reçoivent les nouveaux messages, réactions et changements de modération en temps réel lorsque Supabase Realtime est configuré; les changements sont relus depuis Turso et le polling reste comme secours.
- Les messages restent classés par date pendant leurs deux premières heures. Passé ce délai, les réactions et les likes peuvent les faire remonter dans le mur.
- Le pseudo actif est unique dans la base, sans distinction entre majuscules et minuscules. L’identifiant secret du navigateur reste stable pour préserver les limites de réactions; le serveur n’en stocke que l’empreinte.
- Les visiteurs peuvent aimer et poser ou remplacer une réaction emoji (😂 😮 😢 😡 👍 🎉), avec une réaction emoji active par personne et message. Le tri serveur et la pagination placent d’abord les messages ayant le total le plus élevé de « j’aime » et de réactions emoji, puis départagent par date.
- Les visiteurs peuvent aussi joindre une photo JPEG, PNG ou WebP. Elle est redimensionnée dans le navigateur, limitée côté serveur et affichée sur la note; l’administration la voit dans la modération et peut retirer le message comme n’importe quel autre.
- Chaque message peut être signalé sans ouvrir un logiciel de messagerie. Les signalements arrivent dans la file privée de l’administration. Un filtre anti-spam évite aussi les doublons et les rafales de publication; les mots bloqués sont réglables par l’admin.
- Le site est installable comme application web progressive (PWA), avec un mode hors-ligne limité à la coque de navigation. Les données et les publications restent toujours validées en ligne. Le bouton de partage utilise le partage natif du téléphone ou copie le lien.
- Les messages sont validés sur le serveur et ne peuvent pas être modifiés ou supprimés par les visiteurs.

Vider les données du navigateur crée un nouveau pseudo. Le pseudo n’est pas une identité vérifiée et ne se récupère pas sur un autre appareil : cela garde le parcours simple, sans compte visiteur.

### Demande d’un mur personnel

- Le lien discret « Créer un mur » ouvre un formulaire sans compte ni adresse e-mail.
- Le site affiche un code privé et un lien permanent à conserver. Ils permettent de consulter la décision après fermeture de la session, puis d’ouvrir la personnalisation une fois la demande approuvée par l’admin.
- L’administration privée affiche les demandes en attente et permet de les approuver ou de les refuser.
- L’approbation crée automatiquement un mur avec l’apparence proposée; le lien privé ouvre ensuite le personnalisateur pour les derniers réglages.
- Le mur créé possède un lien public `/w/<slug>` et son apparence est conservée dans Turso. Le détenteur du code peut revenir sur « Gérer mon mur » pour changer le nom ou l’apparence; les visiteurs ne reçoivent jamais ce code.
- L’admin voit les murs créés, peut consulter et modérer leurs messages ou suspendre puis réactiver leur publication.
- Les murs sont supprimés après 12 mois sans message, réaction ou changement de personnalisation. Les messages expirent individuellement après 12 mois.

## API

| Méthode | Route | Description |
| --- | --- | --- |
| `GET` | `/api/health` | État du service et de la base |
| `GET` | `/api/realtime-config` | Paramètres publics du canal temps réel (sans clé secrète) |
| `POST` | `/api/session` | Crée ou retrouve le pseudo à partir de `X-Visitor-Token` |
| `GET` | `/api/walls` | Date actuelle du mur et fuseau configuré |
| `GET` | `/<ADMIN_PANEL_PATH>/api/theme` | Catalogue et réglage du thème du mur général (admin seulement) |
| `PATCH` | `/<ADMIN_PANEL_PATH>/api/theme` | Active le mode automatique ou force un thème (admin seulement) |
| `GET/PATCH` | `/<ADMIN_PANEL_PATH>/api/site-notice` | Affiche ou masque le message d’information global (admin seulement) |
| `GET` | `/api/messages?date=YYYY-MM-DD&limit=30&cursor=…` | Page d’un mur, au plus 50 messages |
| `POST` | `/api/messages` | Crée `{ "text": "…", "photoData": "data:image/jpeg;base64,…" }` sous le pseudo du navigateur (texte ou photo) |
| `POST` | `/api/messages/:id/like` | Réagit au message avec `X-Visitor-Token` |
| `POST` | `/api/messages/:id/reaction` | Ajoute, remplace ou retire une réaction emoji |
| `POST` | `/api/messages/:id/report` | Ajoute un signalement à la file de modération |
| `GET` | `/api/public-walls/:slug` | Renvoie le titre et l’apparence du mur public |
| `GET` | `/api/public-walls/:slug/messages` | Charge les messages et synchronise les modifications de modération |
| `POST` | `/api/public-walls/:slug/messages` | Publie `{ "text": "…", "photoData": "…" }` sur ce mur (texte ou photo) |
| `POST` | `/api/public-walls/:slug/messages/:id/like` | Réagit à un message de ce mur |
| `POST` | `/api/public-walls/:slug/messages/:id/reaction` | Ajoute, remplace ou retire une réaction emoji |
| `POST` | `/api/public-walls/:slug/messages/:id/report` | Signale un message d’un mur personnel |
| `POST` | `/api/wall-requests` | Crée une demande avec occasion/durée et retourne le code de suivi |
| `POST` | `/api/wall-request-status` | Consulte le statut avec le code, même après fermeture de la session; crée le mur approuvé s’il n’existe pas encore |
| `POST` | `/api/personal-walls` | Crée ou actualise un mur approuvé avec `X-Wall-Owner-Code` |
| `GET` | `/api/my-wall` | Charge les réglages du mur correspondant au code privé |
| `PATCH` | `/api/my-wall` | Enregistre le nom et l’apparence avec le code privé |
| `GET` | `/<ADMIN_PANEL_PATH>/api/wall-requests` | Liste les demandes (admin seulement) |
| `PATCH` | `/<ADMIN_PANEL_PATH>/api/wall-requests/:id` | Approuve ou refuse une demande (admin seulement) |
| `GET` | `/<ADMIN_PANEL_PATH>/api/walls` | Liste les murs personnels (admin seulement) |
| `GET` | `/<ADMIN_PANEL_PATH>/api/walls/:id/messages` | Liste les messages d’un mur personnel (admin seulement) |
| `PATCH` | `/<ADMIN_PANEL_PATH>/api/walls/:id` | Suspend ou réactive un mur personnel (admin seulement) |
| `GET` | `/<ADMIN_PANEL_PATH>/api/messages?date=YYYY-MM-DD` | Liste privée des messages du jour, y compris ceux retirés |
| `PATCH` | `/<ADMIN_PANEL_PATH>/api/messages/:id` | Modifie le texte d’un message (admin seulement) |
| `DELETE` | `/<ADMIN_PANEL_PATH>/api/messages/:id` | Retire un message du mur (admin seulement, réversible) |
| `POST` | `/<ADMIN_PANEL_PATH>/api/messages/:id` | Restaure un message retiré (admin seulement) |
| `GET` | `/<ADMIN_PANEL_PATH>/api/stats` | Statistiques de fréquentation et de modération (admin seulement) |
| `GET/PATCH` | `/<ADMIN_PANEL_PATH>/api/moderation` | Lit ou met à jour le filtre de mots (admin seulement) |
| `GET/PATCH` | `/<ADMIN_PANEL_PATH>/api/reports` | Liste et traite les signalements (admin seulement) |
| `GET` | `/<ADMIN_PANEL_PATH>/api/audit` | Journal des actions d’administration (admin seulement) |

Le serveur héberge aussi le frontend sur la même origine. Il limite la taille des requêtes et les écritures par adresse IP, et ajoute des en-têtes de sécurité.

## Limites

Les pseudos ne représentent pas des personnes vérifiées : un autre navigateur obtient un autre pseudo. La limitation de débit actuelle est en mémoire et se réinitialise au redémarrage; pour une forte fréquentation, utiliser un limiteur partagé. Prévoir une sauvegarde Turso et une modération avant une ouverture publique à grande échelle.
