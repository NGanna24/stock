// Services/notificationsAuto.js
//
// Messages envoyés à tous ceux qui ont l'application Miyo sur leur téléphone (patrons et employés) :
//   1. Annonces écrites dans la console Super Admin : tout de suite, ou à la date choisie.
//   2. Fêtes (Noël, Nouvel An, Tabaski, fête nationale…) : le matin du jour de la fête,
//      selon le calendrier géré dans la console. Une fête du Burkina ne va qu'aux boutiques du Burkina.
//   3. Bonjour du matin : un petit message chaque jour (remplacé par le message de fête ce jour-là).
//   4. Rappel de caisse le soir : la caisse est encore ouverte à l'heure choisie (21 h par défaut).
//
// Chacun peut couper le bonjour du matin, les fêtes ou le rappel de caisse dans les paramètres
// de l'application (table preferences_notifications). Les annonces arrivent toujours.
// Les heures sont celles d'Abidjan et de Ouagadougou (= heure UTC).
// Chaque envoi est noté dans push_envois : rien n'est envoyé deux fois, même après un redémarrage.
import { pool } from '../config/db.js';
import Plateforme from '../models/Plateforme.js';
import { envoyerLot } from './notificationsPush.js';

const JOURS = ['dimanche', 'lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi'];
const HEURE_FIN_FETE = 20;   // après 20 h, on n'envoie plus le message de fête (trop tard)
const DUREE_MATIN = 2;       // le bonjour part dans les 2 heures qui suivent l'heure choisie

const jourISO = (d) => d.toISOString().slice(0, 10);
const coupe = (v, max) => String(v ?? '').slice(0, max);

/** Pays d'une boutique d'après le numéro du patron : +226 = Burkina Faso, sinon Côte d'Ivoire */
export const paysDe = (telephone) => (/^\+?226/.test(String(telephone || '').replace(/\s/g, '')) ? 'BF' : 'CI');

/**
 * Prénom à partir du nom complet : « KONÉ Mamadou » -> « Mamadou », « Awa Traoré » -> « Awa ».
 * Le nom de famille est souvent écrit en majuscules : on prend alors le mot qui ne l'est pas.
 */
export function prenomDe(nom) {
    const mots = String(nom || '').trim().split(/\s+/).filter(Boolean);
    if (!mots.length) return '';
    const majuscules = (m) => m.length > 1 && m === m.toUpperCase() && m !== m.toLowerCase();
    const choisi = majuscules(mots[0]) ? (mots.find((m) => !majuscules(m)) || mots[0]) : mots[0];
    const p = choisi.toLowerCase();
    return p.charAt(0).toUpperCase() + p.slice(1);
}

/** Remplace {prenom}, {boutique} et {jour} ; sans prénom, « Bonne année {prenom} ! » devient « Bonne année ! » */
export function remplir(modele, { prenom = '', boutique = '', jour = '' } = {}) {
    return String(modele || '')
        .replace(/ ?\{prenom\}/gi, prenom ? ` ${prenom}` : '')
        .replace(/\{boutique\}/gi, boutique || 'votre boutique')
        .replace(/\{jour\}/gi, jour)
        .replace(/^\s+/, '')
        .replace(/\s+([!?.,:;])/g, (m, p) => (p === '!' || p === '?' || p === ':' || p === ';' ? ` ${p}` : p))
        .replace(/\s{2,}/g, ' ');
}

/* ============================================================
   DESTINATAIRES
   ============================================================ */

/**
 * Comptes ayant au moins un téléphone actif, avec leurs jetons et préférences.
 * cible : 'tous' | 'patrons' | 'employes' ; pays : 'tous' | 'CI' | 'BF'
 */
export async function destinataires({ cible = 'tous', pays = 'tous' } = {}) {
    const [rows] = await pool.query(
        `SELECT a.jeton, a.id_utilisateur, a.type_compte, COALESCE(a.id_employe, 0) AS id_employe,
                IF(a.type_compte = 'employe', e.fullname, u.fullname) AS nom,
                u.telephone AS telephone_patron,
                (SELECT m.nom_commercial FROM magasins m WHERE m.id_utilisateur = a.id_utilisateur
                  ORDER BY m.id_magasin LIMIT 1) AS boutique,
                COALESCE(p.matin, 1) AS matin, COALESCE(p.fetes, 1) AS fetes, COALESCE(p.caisse, 1) AS caisse
           FROM appareils_push a
           JOIN utilisateurs u ON u.id_utilisateur = a.id_utilisateur AND u.actif = 1
           LEFT JOIN employes e ON a.type_compte = 'employe' AND e.id_employe = a.id_employe
           LEFT JOIN preferences_notifications p
                  ON p.id_utilisateur = a.id_utilisateur AND p.type_compte = a.type_compte
                 AND p.id_employe = COALESCE(a.id_employe, 0)
          WHERE a.actif = 1
            AND (a.type_compte = 'utilisateur' OR (e.id_employe IS NOT NULL AND e.actif = 1))`
    );
    const comptes = new Map();
    for (const r of rows) {
        if (cible === 'patrons' && r.type_compte !== 'utilisateur') continue;
        if (cible === 'employes' && r.type_compte !== 'employe') continue;
        const p = paysDe(r.telephone_patron);
        if (pays !== 'tous' && p !== pays) continue;
        const cle = `${r.id_utilisateur}:${r.type_compte === 'employe' ? `e${r.id_employe}` : 'p'}`;
        if (!comptes.has(cle)) {
            comptes.set(cle, {
                cle,
                id_utilisateur: r.id_utilisateur,
                type_compte: r.type_compte,
                id_employe: Number(r.id_employe) || null,
                prenom: prenomDe(r.nom),
                boutique: r.boutique || '',
                pays: p,
                matin: !!Number(r.matin), fetes: !!Number(r.fetes), caisse: !!Number(r.caisse),
                jetons: [],
            });
        }
        comptes.get(cle).jetons.push(r.jeton);
    }
    return [...comptes.values()];
}

/** Combien de personnes et de téléphones recevront une annonce */
export async function compter(filtre) {
    const liste = await destinataires(filtre);
    return { comptes: liste.length, telephones: liste.reduce((n, c) => n + c.jetons.length, 0) };
}

/** Réserve une clé d'envoi pour un compte ; vrai seulement la première fois */
async function reserver(compte, cle) {
    const [r] = await pool.query(
        'INSERT IGNORE INTO push_envois (id_utilisateur, cle) VALUES (?, ?)',
        [compte.id_utilisateur, coupe(`${cle}:${compte.cle.split(':')[1]}`, 100)]
    );
    return r.affectedRows === 1;
}

/** Garde le message dans l'historique de chaque compte (texte propre à chacun) */
async function garderTous(lignes) {
    if (!lignes.length) return;
    try {
        for (let i = 0; i < lignes.length; i += 500) {
            await pool.query(
                'INSERT INTO notifications (id_utilisateur, type_compte, id_employe, titre, texte, type, ecran) VALUES ?',
                [lignes.slice(i, i + 500)]
            );
        }
    } catch (e) {
        console.warn('⚠️ [Push] historique des messages :', e.message);
    }
}

/**
 * Envoie un message personnalisé à une liste de comptes.
 * garder : le message va aussi dans l'historique des notifications de l'application.
 */
async function diffuser(comptes, { titre, texte, type, ecran, garder = true, jour = '' }) {
    const messages = [];
    const historique = [];
    for (const c of comptes) {
        const ctx = { prenom: c.prenom, boutique: c.boutique, jour };
        const t = coupe(remplir(titre, ctx), 150);
        const x = coupe(remplir(texte, ctx), 500);
        for (const to of c.jetons) messages.push({ to, titre: t, texte: x, donnees: { type, ecran } });
        if (garder) historique.push([c.id_utilisateur, c.type_compte, c.type_compte === 'employe' ? c.id_employe : null, t, x, type, ecran]);
    }
    await garderTous(historique);
    const telephones = await envoyerLot(messages);
    return { comptes: comptes.length, telephones };
}

/* ============================================================
   1. ANNONCES DE LA CONSOLE
   ============================================================ */
export async function envoyerAnnonce(id_annonce) {
    // Passe à « envoyée » d'abord : deux serveurs ne l'enverront pas en double
    const [r] = await pool.query(
        "UPDATE annonces_push SET statut = 'envoyee', envoyee_le = NOW() WHERE id_annonce = ? AND statut = 'programmee'",
        [id_annonce]
    );
    if (!r.affectedRows) return null;
    const [[a]] = await pool.query('SELECT * FROM annonces_push WHERE id_annonce = ?', [id_annonce]);
    const liste = await destinataires({ cible: a.cible, pays: a.pays });
    const jour = JOURS[new Date().getUTCDay()];
    const res = await diffuser(liste, { titre: a.titre, texte: a.texte, type: 'annonce', ecran: '/notifications', jour });
    await pool.query('UPDATE annonces_push SET nb_comptes = ?, nb_telephones = ? WHERE id_annonce = ?',
        [res.comptes, res.telephones, id_annonce]);
    return res;
}

async function annoncesProgrammees() {
    const [rows] = await pool.query(
        `SELECT id_annonce FROM annonces_push
          WHERE statut = 'programmee' AND date_prevue IS NOT NULL AND date_prevue <= NOW()
          ORDER BY date_prevue LIMIT 20`
    );
    for (const { id_annonce } of rows) {
        try { await envoyerAnnonce(id_annonce); } catch (e) { console.warn(`⚠️ [Push] annonce ${id_annonce} :`, e.message); }
    }
}

/* ============================================================
   2. FÊTES
   ============================================================ */
export async function fetesDuJour(date) {
    const [rows] = await pool.query(
        `SELECT * FROM fetes_push
          WHERE actif = 1 AND jour = ? AND mois = ? AND (annee IS NULL OR annee = ?)
          ORDER BY heure, id_fete`,
        [date.getUTCDate(), date.getUTCMonth() + 1, date.getUTCFullYear()]
    );
    return rows;
}

const pourCePays = (fete, compte) => fete.pays === 'tous' || fete.pays === compte.pays;

async function envoyerFetes(maintenant, fetes, comptes) {
    const heure = maintenant.getUTCHours();
    const annee = maintenant.getUTCFullYear();
    for (const f of fetes) {
        if (heure < f.heure || heure >= HEURE_FIN_FETE) continue;
        const pour = [];
        for (const c of comptes) {
            if (!c.fetes || !pourCePays(f, c)) continue;
            if (await reserver(c, `fete:${f.id_fete}:${annee}`)) pour.push(c);
        }
        if (pour.length) {
            await diffuser(pour, { titre: f.titre, texte: f.texte, type: 'fete', ecran: '/notifications', jour: JOURS[maintenant.getUTCDay()] });
        }
    }
}

/* ============================================================
   3. BONJOUR DU MATIN
   ============================================================ */
/** Message du jour : un par jour, à tour de rôle (le même pour tout le monde ce jour-là) */
export function messageDuMatin(reglage, date) {
    const liste = reglage.messages?.length ? reglage.messages : ['Belle journée à vous et bonnes ventes !'];
    const n = Math.floor(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()) / 86400000);
    return liste[n % liste.length];
}

async function envoyerMatin(maintenant, reglage, fetes, comptes) {
    const heure = maintenant.getUTCHours();
    if (heure < reglage.heure || heure >= reglage.heure + DUREE_MATIN) return;
    const jour = JOURS[maintenant.getUTCDay()];
    const date = jourISO(maintenant);
    const pour = [];
    for (const c of comptes) {
        if (!c.matin) continue;
        // Jour de fête : le message de fête remplace le bonjour
        if (c.fetes && fetes.some((f) => pourCePays(f, c))) continue;
        if (await reserver(c, `matin:${date}`)) pour.push(c);
    }
    if (!pour.length) return;
    const texte = messageDuMatin(reglage, maintenant);
    // Le bonjour n'encombre pas l'historique : il n'a plus d'intérêt le lendemain
    await diffuser(pour, { titre: `Bon ${jour} {prenom} !`, texte, type: 'matin', ecran: '/', garder: false, jour });
}

/* ============================================================
   4. RAPPEL DE CAISSE LE SOIR
   ============================================================ */
const heureCourte = (d) => {
    const x = new Date(d);
    return `${String(x.getHours()).padStart(2, '0')} h ${String(x.getMinutes()).padStart(2, '0')}`;
};

async function rappelerCaisse(maintenant, reglage, comptes) {
    if (maintenant.getUTCHours() < reglage.heure) return;
    const [sessions] = await pool.query(
        `SELECT id_session, id_utilisateur, date_ouverture, ouvert_par_type, ouvert_par_id, ouvert_par_nom
           FROM sessions_caisse
          WHERE statut = 'ouverte'
            AND date_ouverture >= NOW() - INTERVAL 20 HOUR
            AND date_ouverture <= NOW() - INTERVAL 1 HOUR`
    );
    for (const s of sessions) {
        const pour = comptes.filter((c) => c.id_utilisateur === s.id_utilisateur && c.caisse
            && (c.type_compte === 'utilisateur'
                || (s.ouvert_par_type === 'employe' && c.id_employe === Number(s.ouvert_par_id))));
        if (!pour.length) continue;
        const [r] = await pool.query('INSERT IGNORE INTO push_envois (id_utilisateur, cle) VALUES (?, ?)',
            [s.id_utilisateur, `caisse:${s.id_session}`]);
        if (r.affectedRows !== 1) continue;
        const par = s.ouvert_par_type === 'employe' && s.ouvert_par_nom ? ` par ${s.ouvert_par_nom}` : '';
        await diffuser(pour, {
            titre: 'Caisse pas encore clôturée',
            texte: `La caisse ouverte à ${heureCourte(s.date_ouverture)}${par} est toujours ouverte. Comptez l'argent et clôturez-la avant de fermer la boutique.`,
            type: 'caisse',
            ecran: '/caisse',
        });
    }
}

/* ============================================================
   TOUR (appelé toutes les 10 minutes par notificationsPush.js)
   ============================================================ */
let enCours = false;

export async function tourAutomatique(maintenant = new Date()) {
    if (enCours) return;
    enCours = true;
    try {
        await annoncesProgrammees();
        const reglages = (await Plateforme.reglages()).notifications;
        const comptes = await destinataires();
        if (!comptes.length) return;
        const fetes = reglages.fetes.actif ? await fetesDuJour(maintenant) : [];
        if (fetes.length) await envoyerFetes(maintenant, fetes, comptes);
        if (reglages.matin.actif) await envoyerMatin(maintenant, reglages.matin, fetes, comptes);
        if (reglages.caisse.actif) await rappelerCaisse(maintenant, reglages.caisse, comptes);
    } finally {
        enCours = false;
    }
}

export default { destinataires, compter, envoyerAnnonce, fetesDuJour, messageDuMatin, tourAutomatique, remplir, prenomDe, paysDe };
