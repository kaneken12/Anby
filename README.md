# Anby — Bot WhatsApp (Baileys + Lower Tower Supabase + SQLite local)

Anby conserve sa personnalité d'origine tout en embarquant la connexion directe à la base Supabase de **lower-tower-site**, une mémoire SQLite locale persistante (`node:sqlite`), un apprentissage adaptatif avec rotation dédiée de **10 clés Gemini (5 conversations + 5 apprentissage)**, la bureautique, les tâches/rappels, les maths, la gestion de groupe et l'envoi systématique de stickers d'humeur (`Anby Lycoris • C-2`).

## Prérequis (Termux / Linux / Node >= 22.5)
- Node.js `>= 22.5.0` (embarque `node:sqlite`, zéro compilation native).
- `ffmpeg` (optionnel, utile uniquement pour convertir des images/vidéos via `!sticker` ; l'envoi des stickers d'humeur `.webp` fonctionne sans `ffmpeg` ni `sharp`).

## Installation
```bash
npm install --allow-git=all
cp .env.example .env
```

Renseigne dans `.env` :
1. **10 clés API Gemini** :
   - `GEMINI_CHAT_API_KEY_1` .. `GEMINI_CHAT_API_KEY_5` (conversations uniquement)
   - `GEMINI_LEARN_API_KEY_1` .. `GEMINI_LEARN_API_KEY_5` (apprentissage & résumés uniquement)
2. **Base Lower Tower (`lower-tower-site`)** :
   - `SUPABASE_URL` et `SUPABASE_PUBLISHABLE_KEY` (déjà préremplis avec les valeurs publiques du site)
   - `LOWER_TOWER_ADMIN_PHONE` et `LOWER_TOWER_ADMIN_PASSWORD` (compte OWNER/ADMIN du site pour créditer/débiter/gérer les comptes)
3. **Connexion WhatsApp** :
   - `AUTH_MODE=pairing` + `PAIRING_PHONE_NUMBER=2376XXXXXXXX` (ou `AUTH_MODE=qr`)

## Démarrage & Reconnexion par Session ID
```bash
npm start            # selon AUTH_MODE dans .env
npm run start:pairing
npm run start:qr
npm run start:session -- <SESSION_ID>
npm run session:export   # affiche le SESSION_ID actif (sans démarrer le socket)
npm run session:list     # liste les sessions sauvegardées en SQLite
```

Tant que l'appareil lié reste connecté dans WhatsApp (*Appareils connectés*), tu peux reconnecter Anby après une déconnexion ou réinstallation de Termux sans supprimer l'appareil connecté :
- Renseigne `SESSION_ID=ANBY~...` (ou l'ID court local `anby-...`) dans `.env`, puis `npm start`
- Ou lance directement `npm start -- --session <SESSION_ID>`
- Sur WhatsApp (owner en privé ou groupe), `!session` envoie ton `SESSION_ID` en message privé.

## Fonctionnalités
- **Banque & Comptes Lower Tower** (synchronisés en direct avec `lower-tower-site` via RPC Supabase) : consultation de fiches Wallet (`!wallet`, `!bank`), crédits/débits (`!credit`, `!debit`), transferts/dépôts (`!depot`), prêts & Ask Loan (`!prets`), historique (`!historique`), fiches officielles (`!fiche`), liaison session joueur (`!connexion <mdp>` en DM), gestion joueurs & unions (en langage naturel ou par commande).
- **Mémoire locale persistante & apprentissage** : SQLite (`./data/anby.db`), écoute passive en groupe, glossaire/argot, profils & affinité, résumés long-terme, `!memory`, `!learn`, `!forget`.
- **Stickers d'humeur** : un sticker `.webp` (512×512, EXIF `Anby Lycoris • C-2`) correspondant à l'humeur du moment (`blase`, `indifferente`, `irritee`, `fatiguee`, `flemmarde`, `reflexive`, `contente`, `surprise`) est envoyé après chaque message. `!sticker`, `!savesticker`, `!stickers`.
- **Tâches & Rappels** : par demandes naturelles (*« note que… »*, *« rappelle-moi demain à 9h… »*) ou par commandes (`!task`, `!remind`, `!tasks`, `!done`, `!deltask`, `!cleartasks`).
- **Bureautique & Maths** : `!mail`, `!cr`, `!resume`, `!corriger`, `!traduire`, `!doc`, lecture PDF/CSV/TXT, `!calc`, `!deriv`.
- **Groupes & Diagnostic** : par demandes naturelles ou commandes (`!add`, `!kick`, `!promote`, `!demote`, `!tagall`, `!hidetag`, `!close`, `!open`, `!setname`, `!setdesc`, `!setpp`, `!del`, `!creategroup`, `!join`, `!leave`, `!groupinfo`, `!status`).
- **Écriture en gras & propre numéro** : Anby écrit systématiquement en gras WhatsApp (`*texte*`) et répond à tes demandes même lorsqu'elle est connectée sur ton propre numéro (`RESPOND_TO_SELF=true`).
