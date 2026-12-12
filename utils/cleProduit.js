// utils/cleProduit.js
//
// Reconnaître le même produit écrit de plusieurs façons :
//   « Amortisseur », « amortisseur », « Amortisseurs », « AMORTISSEUR » → même produit
//   « GN125 », « GN 125 », « Gn-125 »                                → même modèle
// Règles : sans majuscules ni accents, sans espaces ni ponctuation, et le « s » ou le « x »
// du pluriel est ignoré à la fin d'un mot de plus de 3 lettres (« Pneux » = « Pneu »).
// Le « + » reste (« Piston + » et « Piston ++ » sont deux produits différents).

export function cleTexte(valeur) {
    return String(valeur ?? '')
        .toLowerCase()
        .normalize('NFD')
        .replace(/[̀-ͯ]/g, '')
        .replace(/[^a-z0-9+]+/g, ' ')
        .trim()
        .split(' ')
        .filter(Boolean)
        // Pluriel retiré seulement sur les mots (pas sur les codes de modèle : CG125S reste CG125S)
        .map((mot) => (mot.length > 3 && !/\d/.test(mot) && /[sx]$/.test(mot) && !/ss$/.test(mot) ? mot.slice(0, -1) : mot))
        .join('');
}

export const cleProduit = (nom, modele, marque) => [cleTexte(nom), cleTexte(modele), cleTexte(marque)].join('|');

const nomDe = async (db, table, colId, id) => {
    if (!id) return null;
    const [rows] = await db.execute(`SELECT nom FROM ${table} WHERE ${colId} = ?`, [id]);
    return rows[0]?.nom ?? null;
};

/**
 * Cherche un produit déjà présent qui est « le même » (nom, modèle et marque, aux règles ci-dessus près).
 * @param db           pool ou connexion (transaction)
 * @param table        'produits' ou 'produits_entrepot'
 * @param idCol        'id_produit' ou 'id_produit_entrepot'
 * @param filtreSql    filtre sur p (ex : 'p.id_utilisateur = ?' ou 'p.id_entrepot = ? AND p.actif = 1')
 * @param filtreParams valeurs du filtre
 * @returns la ligne trouvée ({ id, nom, id_modele, id_marque, modele_nom, marque_nom }) ou null
 */
export async function trouverProduitSemblable(db, {
    table, idCol, filtreSql, filtreParams = [], nom, idModele = null, idMarque = null,
    nomModele, nomMarque, excludeId = null,
}) {
    if (!String(nom ?? '').trim()) return null;
    const modele = nomModele !== undefined ? nomModele : await nomDe(db, 'modeles', 'id_modele', idModele);
    const marque = nomMarque !== undefined ? nomMarque : await nomDe(db, 'marques', 'id_marque', idMarque);
    const cible = cleProduit(nom, modele, marque);
    const [rows] = await db.execute(
        `SELECT p.${idCol} AS id, p.nom, p.id_modele, p.id_marque, md.nom AS modele_nom, m.nom AS marque_nom
           FROM ${table} p
           LEFT JOIN modeles md ON md.id_modele = p.id_modele
           LEFT JOIN marques m ON m.id_marque = p.id_marque
          WHERE ${filtreSql}${excludeId ? ` AND p.${idCol} <> ?` : ''}`,
        excludeId ? [...filtreParams, excludeId] : filtreParams
    );
    return rows.find((r) => cleProduit(r.nom, r.modele_nom, r.marque_nom) === cible) || null;
}

/**
 * Recherche par mots pour le SQL : chaque mot doit se trouver dans un des champs.
 * « gn125 » trouve « GN-125 » ou « GN 125 », « amortisseurs » trouve « Amortisseur ».
 */
export function rechercheSqlParMots(texte, champs) {
    const mots = String(texte || '').trim().split(/\s+/).filter(Boolean).slice(0, 8);
    if (!mots.length) return { sql: '', params: [] };
    const compacte = (c) => `REPLACE(REPLACE(REPLACE(REPLACE(${c}, '-', ''), ' ', ''), '/', ''), '.', '')`;
    const parties = [];
    const params = [];
    for (const brut of mots) {
        const mot = brut.length > 3 && !/\d/.test(brut) && /[sxSX]$/.test(brut) && !/ss$/i.test(brut) ? brut.slice(0, -1) : brut;
        const serre = mot.replace(/[-\s/.]/g, '');
        parties.push(`(${champs.map((c) => `${c} LIKE ? OR ${compacte(c)} LIKE ?`).join(' OR ')})`);
        for (let i = 0; i < champs.length; i++) params.push(`%${mot}%`, `%${serre}%`);
    }
    return { sql: `(${parties.join(' AND ')})`, params };
}
