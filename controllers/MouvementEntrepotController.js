// controllers/MouvementEntrepotController.js
import MouvementEntrepot from '../models/MouvementEntrepot.js';
import Entrepot from '../models/Entrepot.js';
import CommandeAchat from '../models/CommandeAchat.js';
import StockManuelEntrepot, { MOTIFS_SORTIE } from '../models/StockManuelEntrepot.js';
import ExcelJS from 'exceljs';
import { pool } from '../config/db.js';

class MouvementEntrepotController {
    static async _checkAccess(id_entrepot, id_utilisateur) {
        const ok = (await Entrepot.isMembre(id_entrepot, id_utilisateur))
            || (await CommandeAchat.estProprietaireEntrepot(id_entrepot, id_utilisateur));
        if (!ok) {
            const err = new Error('Accès refusé à cet entrepôt');
            err.statusCode = 403;
            throw err;
        }
    }

    static _id(v) {
        const n = parseInt(v, 10);
        if (!n || n < 1) {
            const err = new Error('Entrepôt invalide');
            err.statusCode = 400;
            throw err;
        }
        return n;
    }

    static _error(res, error, fallback) {
        const status = error.statusCode || 500;
        if (status >= 500) console.error('❌ MouvementEntrepot:', error);
        return res.status(status).json({ success: false, message: status >= 500 ? fallback : error.message });
    }

    /** GET /entrepots/:id_entrepot/mouvements?type=&q=&date_debut=&date_fin=&id_produit_entrepot=&page=&limit= */
    static async list(req, res) {
        try {
            const id_entrepot = MouvementEntrepotController._id(req.params.id_entrepot);
            await MouvementEntrepotController._checkAccess(id_entrepot, req.workspaceId);
            const data = await MouvementEntrepot.list(id_entrepot, req.query);
            res.json({ success: true, ...data });
        } catch (error) {
            MouvementEntrepotController._error(res, error, 'Erreur lors du chargement des mouvements');
        }
    }

    /** GET /entrepots/:id_entrepot/synthese?jours=30 */
    static async synthese(req, res) {
        try {
            const id_entrepot = MouvementEntrepotController._id(req.params.id_entrepot);
            await MouvementEntrepotController._checkAccess(id_entrepot, req.workspaceId);
            const jours = [7, 30, 90].includes(parseInt(req.query.jours, 10)) ? parseInt(req.query.jours, 10) : 30;
            const data = await MouvementEntrepot.synthese(id_entrepot, jours);
            res.json({ success: true, data });
        } catch (error) {
            MouvementEntrepotController._error(res, error, "Erreur lors du chargement de l'aperçu");
        }
    }

    /** POST /entrepots/:id_entrepot/entrees  { items, provenance?, bon_livraison?, notes?, date? } */
    static entree(req, res) { return MouvementEntrepotController._manuel(req, res, 'entree'); }

    /** POST /entrepots/:id_entrepot/sorties  { items, motif, notes?, date? } */
    static sortie(req, res) { return MouvementEntrepotController._manuel(req, res, 'sortie'); }

    static async _manuel(req, res, sens) {
        try {
            const id_entrepot = MouvementEntrepotController._id(req.params.id_entrepot);
            await MouvementEntrepotController._checkAccess(id_entrepot, req.workspaceId);
            const d = req.body || {};
            const r = await StockManuelEntrepot.enregistrer({
                id_entrepot,
                id_utilisateur: req.workspaceId,
                sens,
                items: (Array.isArray(d.items) ? d.items : []).map((it) => ({
                    id_produit_entrepot: parseInt(it.id_produit_entrepot, 10),
                    id_unite_vente: it.id_unite_vente ? parseInt(it.id_unite_vente, 10) : null,
                    quantite: it.quantite,
                })),
                motif: d.motif || null,
                provenance: d.provenance || null,
                bon_livraison: d.bon_livraison || null,
                notes: d.notes || null,
                date: d.date || null,
            });
            const n = r.lignes.length;
            res.status(201).json({
                success: true,
                message: sens === 'entree'
                    ? `Entrée ${r.reference} enregistrée : ${n} produit(s) ajouté(s) au stock`
                    : `Sortie ${r.reference} enregistrée : ${n} produit(s) retiré(s) du stock`,
                data: r,
            });
        } catch (error) {
            MouvementEntrepotController._error(res, error, "Erreur lors de l'enregistrement");
        }
    }

    /** GET /entrepots/:id_entrepot/motifs-sortie */
    static motifs(req, res) {
        res.json({ success: true, motifs: Object.entries(MOTIFS_SORTIE).map(([id, libelle]) => ({ id, libelle })) });
    }

    /** GET /entrepots/:id_entrepot/stock/export : le stock de l'entrepôt en Excel */
    static async exporter(req, res) {
        try {
            const id_entrepot = MouvementEntrepotController._id(req.params.id_entrepot);
            await MouvementEntrepotController._checkAccess(id_entrepot, req.workspaceId);
            const [[ent]] = await pool.query('SELECT nom, ville FROM entrepots WHERE id_entrepot = ?', [id_entrepot]);
            // Export filtré : ?ids=1,2,3 (les produits affichés après les filtres) et ?filtre=texte lisible
            const idsFiltre = req.query.ids !== undefined
                ? [...new Set(String(req.query.ids).split(',').map(Number).filter((n) => Number.isInteger(n) && n > 0))].slice(0, 5000)
                : null;
            if (idsFiltre && !idsFiltre.length) {
                return res.status(400).json({ success: false, message: 'Aucun produit à exporter avec ces filtres' });
            }
            const filtreTexte = String(req.query.filtre || '').slice(0, 300);
            const [rows] = await pool.query(
                `SELECT p.id_produit_entrepot, p.nom, c.nom AS categorie, ma.nom AS marque, mo.nom AS modele,
                        p.emplacement, p.rayon, p.etagere, u.nom AS unite, p.quantite_stock,
                        p.quantite_minimale, p.quantite_maximale, p.prix_achat, p.prix_vente
                   FROM produits_entrepot p
                   LEFT JOIN categories c ON c.id_categorie = p.id_categorie
                   LEFT JOIN marques ma ON ma.id_marque = p.id_marque
                   LEFT JOIN modeles mo ON mo.id_modele = p.id_modele
                   LEFT JOIN unites u ON u.id_unite = p.id_unite
                  WHERE p.id_entrepot = ? AND p.actif = 1${idsFiltre ? ' AND p.id_produit_entrepot IN (?)' : ''}
                  ORDER BY COALESCE(NULLIF(p.emplacement, ''), 'zzz'), p.rayon, p.etagere, p.nom`,
                idsFiltre ? [id_entrepot, idsFiltre] : [id_entrepot]
            );
            const ids = rows.map((r) => r.id_produit_entrepot);
            const [unites] = ids.length ? await pool.query(
                `SELECT id_produit_entrepot, nom, quantite_base, prix_achat, prix_vente FROM unites_vente_entrepot
                  WHERE id_produit_entrepot IN (?) AND actif = 1 AND quantite_base > 1
                  ORDER BY quantite_base DESC`, [ids]) : [[]];
            const uParP = new Map();
            // Le carton : l'unité « Carton », sinon le plus grand conditionnement (liste triée du plus grand au plus petit)
            const estCarton = (u) => String(u.nom || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim() === 'carton';
            unites.forEach((u) => {
                const deja = uParP.get(u.id_produit_entrepot);
                if (!deja || (estCarton(u) && !estCarton(deja))) uParP.set(u.id_produit_entrepot, u);
            });

            const wb = new ExcelJS.Workbook();
            wb.creator = 'Miyo';
            const ws = wb.addWorksheet('Stock', { views: [{ state: 'frozen', ySplit: 3 }] });
            ws.columns = [
                { key: 'n', width: 6 }, { key: 'nom', width: 34 }, { key: 'categorie', width: 18 },
                { key: 'marque', width: 14 }, { key: 'modele', width: 14 }, { key: 'emplacement', width: 26 },
                { key: 'stock', width: 12 }, { key: 'unite', width: 10 }, { key: 'detail', width: 22 },
                { key: 'min', width: 10 }, { key: 'max', width: 10 }, { key: 'pa', width: 13 }, { key: 'pv', width: 13 },
                { key: 'valeur', width: 15 }, { key: 'pcs', width: 11 }, { key: 'pac', width: 15 }, { key: 'pvc', width: 15 },
            ];
            ws.mergeCells('A1:Q1');
            ws.getCell('A1').value = `Stock de l'entrepôt ${ent?.nom || ''}${ent?.ville ? ` (${ent.ville})` : ''} au ${new Date().toLocaleDateString('fr-FR')}`;
            ws.getCell('A1').font = { bold: true, size: 14 };
            if (idsFiltre) {
                ws.mergeCells('A2:Q2');
                ws.getCell('A2').value = `Filtres : ${filtreTexte || 'sélection'} · ${rows.length} produit${rows.length > 1 ? 's' : ''}`;
                ws.getCell('A2').font = { italic: true, color: { argb: 'FF555555' } };
            }
            const entete = ws.getRow(3);
            entete.values = ['N°', 'Produit', 'Catégorie', 'Marque', 'Modèle', 'Emplacement', 'Stock', 'Unité',
                'Soit', 'Minimum', 'Maximum', "Prix d'achat", 'Prix de vente', "Valeur (prix d'achat)",
                'Pièces dans 1 carton', "Prix d'achat d'un carton", "Prix de vente d'un carton"];
            entete.font = { bold: true, color: { argb: 'FFFFFFFF' } };
            entete.eachCell((c) => { c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFC2410C' } }; });
            let total = 0;
            rows.forEach((r, i) => {
                const stock = parseFloat(r.quantite_stock) || 0;
                const u = uParP.get(r.id_produit_entrepot);
                let soit = '';
                if (u && stock > 0) {
                    const b = parseFloat(u.quantite_base) || 1;
                    const n = Math.floor(stock / b);
                    const reste = Math.round((stock - n * b) * 100) / 100;
                    soit = [n > 0 && `${n} ${u.nom}`, reste > 0 && `${reste} ${r.unite || ''}`.trim()].filter(Boolean).join(' + ');
                }
                const valeur = Math.round(stock * (parseFloat(r.prix_achat) || 0));
                total += valeur;
                ws.addRow({
                    n: i + 1, nom: r.nom, categorie: r.categorie || '', marque: r.marque || '', modele: r.modele || '',
                    emplacement: [r.emplacement, r.rayon, r.etagere].filter(Boolean).join(' › ') || 'Non rangé',
                    stock, unite: r.unite || '', detail: soit,
                    min: parseFloat(r.quantite_minimale) || 0, max: parseFloat(r.quantite_maximale) || 0,
                    pa: Math.round(parseFloat(r.prix_achat) || 0), pv: Math.round(parseFloat(r.prix_vente) || 0), valeur,
                    pcs: u ? Math.round(parseFloat(u.quantite_base) || 0) : null,
                    pac: u && parseFloat(u.prix_achat) > 0 ? Math.round(parseFloat(u.prix_achat)) : null,
                    pvc: u && parseFloat(u.prix_vente) > 0 ? Math.round(parseFloat(u.prix_vente)) : null,
                });
            });
            const tot = ws.addRow({ nom: 'Total', valeur: total });
            tot.font = { bold: true };
            ['pa', 'pv', 'valeur', 'pac', 'pvc'].forEach((k) => { ws.getColumn(k).numFmt = '#,##0 "FCFA"'; });

            const buffer = await wb.xlsx.writeBuffer();
            const nomFichier = `stock-${String(ent?.nom || 'entrepot').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-zA-Z0-9]+/g, '-').toLowerCase()}.xlsx`;
            res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
            res.setHeader('Content-Disposition', `attachment; filename="${nomFichier}"`);
            return res.send(Buffer.from(buffer));
        } catch (error) {
            MouvementEntrepotController._error(res, error, "Erreur lors de l'export du stock");
        }
    }
}

export default MouvementEntrepotController;