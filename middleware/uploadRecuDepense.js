// middleware/uploadRecuDepense.js
// Photo ou PDF du reçu d'une dépense (facultatif).
// Rangé HORS du dossier public /uploads : il n'est servi qu'au magasin à qui appartient la dépense.
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DOSSIER_RECUS_DEPENSES = path.join(__dirname, '..', 'prive', 'depenses');
if (!fs.existsSync(DOSSIER_RECUS_DEPENSES)) fs.mkdirSync(DOSSIER_RECUS_DEPENSES, { recursive: true });

const EXTENSIONS = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.pdf': 'application/pdf' };

const stockage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, DOSSIER_RECUS_DEPENSES),
    filename: (req, file, cb) => {
        const ext = path.extname(file.originalname || '').toLowerCase();
        cb(null, `dep-${Date.now()}-${crypto.randomBytes(8).toString('hex')}${ext}`);
    },
});

const televerser = multer({
    storage: stockage,
    limits: { fileSize: 5 * 1024 * 1024, files: 1 },
    fileFilter: (req, file, cb) => {
        const ext = path.extname(file.originalname || '').toLowerCase();
        if (EXTENSIONS[ext] && (file.mimetype === EXTENSIONS[ext] || file.mimetype === 'application/octet-stream')) return cb(null, true);
        cb(Object.assign(new Error('Reçu refusé : photo (JPG, PNG, WEBP) ou PDF seulement'), { statusCode: 400 }));
    },
}).single('recu');

// Le fichier est facultatif ; les erreurs deviennent un message clair
export const uploadRecuDepense = (req, res, next) => televerser(req, res, (err) => {
    if (!err) return next();
    const message = err.code === 'LIMIT_FILE_SIZE' ? 'Reçu trop lourd (5 Mo maximum)' : err.message;
    return res.status(400).json({ success: false, message });
});

export const typeRecu = (nom) => EXTENSIONS[path.extname(nom || '').toLowerCase()] || 'application/octet-stream';

export const supprimerRecu = (nom) => {
    try { if (nom) fs.unlinkSync(path.join(DOSSIER_RECUS_DEPENSES, path.basename(nom))); } catch { /* déjà absent */ }
};
