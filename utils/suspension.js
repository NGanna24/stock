// utils/suspension.js
// Boutique désactivée par le Super Admin (abonnement non payé…) : le patron ET ses
// employés ne peuvent plus se connecter ni rien faire, avec un message clair.
// Réactiver la boutique remet tout en marche, sans rien perdre.
import { pool } from '../config/db.js';

export const CODE_SUSPENDU = 'MAGASIN_SUSPENDU';
export const MESSAGE_SUSPENDU =
    "Accès suspendu : l'abonnement de cette boutique n'est pas à jour. Contactez Miyo pour le réactiver.";

// Petit cache (30 s) pour ne pas interroger la base à chaque requête
const DUREE_CACHE = 30 * 1000;
const cache = new Map();

/** La boutique de ce patron est-elle désactivée ? (aucune boutique active) */
export async function boutiqueSuspendue(idPatron) {
    if (!idPatron) return false;
    const deja = cache.get(idPatron);
    if (deja && Date.now() - deja.t < DUREE_CACHE) return deja.suspendue;
    const [[r]] = await pool.query(
        'SELECT COUNT(*) AS nb, COALESCE(MAX(actif), 1) AS actif FROM magasins WHERE id_utilisateur = ?',
        [idPatron]
    );
    const suspendue = Number(r?.nb) > 0 && !Number(r?.actif);
    cache.set(idPatron, { suspendue, t: Date.now() });
    return suspendue;
}

/** À appeler quand le Super Admin active / désactive une boutique (effet immédiat). */
export function oublierSuspensions() {
    cache.clear();
}
