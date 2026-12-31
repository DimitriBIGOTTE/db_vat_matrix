/**
 * VAT Matrix - alertes (une par transaction) et correction des transactions.
 * @NApiVersion 2.1
 * @NModuleScope SameAccount
 */
define(['N/search', 'N/record', 'N/runtime', 'N/format', './db_vat_matrix_lib', './db_vat_config'], (search, record, runtime, format, lib, CONFIG) => {

    const { BODY, STATUS, isTrue, str } = lib;
    const TYPE = 'customrecord_db_vat_alert';
    const F = {
        tran: 'custrecord_db_vat_alert_tran',
        tranType: 'custrecord_db_vat_alert_type',
        state: 'custrecord_db_vat_alert_state',
        status: 'custrecord_db_vat_alert_status',
        detail: 'custrecord_db_vat_alert_detail',
        sig: 'custrecord_db_vat_alert_sig',
        comment: 'custrecord_db_vat_alert_comment',
        user: 'custrecord_db_vat_alert_user'
    };
    const STATE = { OPEN: 'OUVERTE', IGNORED: 'IGNOREE', RESOLVED: 'RESOLUE' };
    const EDITABLE_SO = ['A', 'B']; // Pending Approval, Pending Fulfillment

    // ---------------------------------------------------------------- Alertes
    const find = (tranId) => {
        const r = search.create({
            type: TYPE,
            filters: [[F.tran, 'equalto', tranId]],
            columns: [F.state, F.sig]
        }).run().getRange({ start: 0, end: 1 })[0];
        return r ? { id: r.id, state: str(r.getValue({ name: F.state })), sig: str(r.getValue({ name: F.sig })) } : null;
    };

    /** Alertes ouvertes ou ignorées, indexées par ID de transaction (pour l'audit). */
    const active = () => {
        const out = {};
        const paged = search.create({
            type: TYPE,
            filters: [[F.state, 'is', STATE.OPEN], 'OR', [F.state, 'is', STATE.IGNORED]],
            columns: [F.tran, F.tranType, F.sig]
        }).runPaged({ pageSize: 1000 });
        paged.pageRanges.forEach(({ index }) => paged.fetch({ index }).data.forEach((r) => {
            out[str(r.getValue({ name: F.tran }))] = { type: str(r.getValue({ name: F.tranType })), sig: str(r.getValue({ name: F.sig })) };
        }));
        return out;
    };

    const isIgnored = (alert, res) => !!(alert && res && res.sig && alert.state === STATE.IGNORED && alert.sig === res.sig);

    const setState = (alertId, values) => record.submitFields({ type: TYPE, id: alertId, values });

    /** Met l'alerte en phase avec le contrôle. Une alerte ignorée ne se rouvre que si l'écart a changé. */
    const sync = (tranType, tranId, res, alert = find(tranId)) => {
        const hasIssue = !!(res && res.issues.length);
        if (!hasIssue) {
            if (alert && alert.state !== STATE.RESOLVED) setState(alert.id, { [F.state]: STATE.RESOLVED });
            return null;
        }
        if (alert && alert.sig === res.sig && alert.state !== STATE.RESOLVED) return alert.state;
        const values = {
            [F.state]: STATE.OPEN, [F.status]: res.status, [F.detail]: res.detail, [F.sig]: res.sig, [F.comment]: '', [F.user]: ''
        };
        if (alert) {
            setState(alert.id, values);
        } else {
            const rec = record.create({ type: TYPE });
            rec.setValue({ fieldId: F.tran, value: Number(tranId) });
            rec.setValue({ fieldId: F.tranType, value: tranType });
            Object.keys(values).forEach((fieldId) => rec.setValue({ fieldId, value: values[fieldId] }));
            rec.save();
        }
        return STATE.OPEN;
    };

    // ---------------------------------------------------------------- Périodes comptables clôturées
    /** Factures seulement : une SO n'a pas de période comptable. */
    const isClosedPeriod = (rec) => {
        const id = rec.type === record.Type.INVOICE && str(rec.getValue({ fieldId: 'postingperiod' }));
        if (!id) return false;
        return isTrue(search.lookupFields({ type: search.Type.ACCOUNTING_PERIOD, id, columns: ['closed'] }).closed);
    };

    const closedPeriods = () => {
        const ids = new Set();
        search.create({ type: search.Type.ACCOUNTING_PERIOD, filters: [['closed', 'is', 'T']], columns: ['internalid'] })
            .run().each((r) => { ids.add(str(r.id)); return true; });
        return ids;
    };

    // ---------------------------------------------------------------- Écriture sur la transaction
    const legalField = (type) => (type === record.Type.INVOICE ? CONFIG.LEGAL_FIELD_INVOICE : CONFIG.LEGAL_FIELD_SO);

    /** Mention à écrire ; undefined = ne pas toucher au champ. */
    const legalValue = (rec, res, matrix, fixed) => {
        const conform = res && (fixed || !res.fixes.length);
        if (conform && res.legal) return res.legal;
        // On n'efface qu'un texte issu de la matrice, jamais une saisie manuelle ou un autre script
        const current = str(rec.getValue({ fieldId: legalField(rec.type) }));
        return matrix.some((r) => r.legal && current.includes(r.legal)) ? '' : undefined;
    };

    const writeResult = (rec, status, detail, legal) => {
        const values = {};
        const put = (fieldId, value) => {
            if (value !== undefined && str(rec.getValue({ fieldId })) !== str(value)) values[fieldId] = value;
        };
        put(BODY.status, status);
        put(BODY.detail, detail);
        put(legalField(rec.type), legal);
        if (Object.keys(values).length) {
            record.submitFields({ type: rec.type, id: rec.id, values, options: { ignoreMandatoryFields: true } });
        }
    };

    /** rec doit être chargé en mode dynamique : le changement de tax code recalcule taux et montants. */
    const applyFixes = (rec, res, matrix) => {
        res.fixes.forEach((f) => {
            if (f.fieldId) { rec.setValue({ fieldId: f.fieldId, value: f.expected }); return; }
            rec.selectLine({ sublistId: 'item', line: f.line });
            rec.setCurrentSublistValue({ sublistId: 'item', fieldId: 'taxcode', value: f.expected });
            rec.commitLine({ sublistId: 'item' });
        });
        const left = res.issues.filter((i) => i.status !== STATUS.WRONG);
        rec.setValue({ fieldId: BODY.status, value: left.length ? left[0].status : STATUS.FIXED });
        rec.setValue({ fieldId: BODY.detail, value: res.detail });
        const legal = legalValue(rec, res, matrix, true);
        if (legal !== undefined) rec.setValue({ fieldId: legalField(rec.type), value: legal });
        rec.save({ ignoreMandatoryFields: true });
    };

    const isEditableSo = (rec) => rec.type === record.Type.SALES_ORDER
        && EDITABLE_SO.includes(str(rec.getValue({ fieldId: 'orderstatus' })));

    const whyNotEditable = (rec, allowInvoices) => {
        if (rec.type === record.Type.SALES_ORDER) {
            return isEditableSo(rec) ? '' : 'SO déjà expédiée, facturée ou clôturée : correction manuelle.';
        }
        if (rec.type !== record.Type.INVOICE) return 'Type de transaction non géré.';
        if (isClosedPeriod(rec)) return 'Période comptable clôturée : facture non modifiable.';
        if (!allowInvoices) return 'La correction des factures est désactivée : passer par un avoir.';
        const total = Number(rec.getValue({ fieldId: 'total' }));
        const remaining = Number(rec.getValue({ fieldId: 'amountremaining' }));
        return Math.abs(total - remaining) < 0.005 ? '' : 'Facture déjà réglée ou lettrée, même en partie : passer par un avoir.';
    };

    /** Correction demandée depuis la page. Relit la transaction, corrige, puis vérifie le résultat enregistré. */
    const correct = (type, id, allowInvoices) => {
        const matrix = lib.loadMatrix();
        const load = () => record.load({ type, id, isDynamic: true });
        const check = (rec) => (isTrue(rec.getValue({ fieldId: BODY.override })) ? null : lib.evaluate(rec, matrix));

        const rec = load();
        const res = check(rec);
        if (!res || !res.issues.length) {
            sync(type, id, null);
            return { done: true, message: 'Déjà conforme : alerte fermée.' };
        }
        if (!res.fixes.length) {
            sync(type, id, res);
            return { done: false, message: 'Pas de correction possible : la matrice est contradictoire ou une donnée manque.' };
        }
        const refusal = whyNotEditable(rec, allowInvoices);
        if (refusal) return { done: false, message: refusal };

        applyFixes(rec, res, matrix);
        const after = check(load());
        sync(type, id, after);
        return after && after.issues.length
            ? { done: false, message: `Enregistrée, mais un écart subsiste :\n${after.detail}` }
            : { done: true, message: 'Transaction corrigée.' };
    };

    // ---------------------------------------------------------------- Actions de la page
    const currentUser = () => {
        const u = runtime.getCurrentUser();
        return `${u.name} - ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC`;
    };
    const ignore = (tranId, comment) => {
        const alert = find(tranId);
        if (!alert || alert.state === STATE.RESOLVED) return { done: false, message: 'Alerte déjà fermée.' };
        setState(alert.id, { [F.state]: STATE.IGNORED, [F.comment]: str(comment).slice(0, 1000), [F.user]: currentUser() });
        return { done: true, message: 'Alerte ignorée.' };
    };
    const reopen = (tranId) => {
        const alert = find(tranId);
        if (!alert || alert.state !== STATE.IGNORED) return { done: false, message: 'Cette alerte n\'est pas ignorée.' };
        setState(alert.id, { [F.state]: STATE.OPEN, [F.comment]: '', [F.user]: '' });
        return { done: true, message: 'Alerte réactivée.' };
    };

    const isoDate = (text) => {
        try {
            const d = format.parse({ value: text, type: format.Type.DATE });
            return [d.getFullYear(), d.getMonth() + 1, d.getDate()].map((x) => String(x).padStart(2, '0')).join('-');
        } catch (e) { return ''; }
    };

    // Factures : statut de facturation électronique et envoi par email (affichage seulement)
    const EINVOICE_FIELD = 'custbody_nov_einvoice_status';
    const EMAIL_FIELD = 'custbody_invoice_emailsent';
    const LIMIT = 1000;
    const list = (state) => {
        const rows = search.create({
            type: TYPE,
            filters: [[F.state, 'is', state]],
            columns: [search.createColumn({ name: F.tran, sort: search.Sort.DESC }), F.tranType, F.status, F.detail, F.comment, F.user]
        }).run().getRange({ start: 0, end: LIMIT });
        if (!rows.length) return { rows: [], truncated: false, closed: 0 };
        const closed = closedPeriods();
        let hidden = 0;

        const info = {};
        // Colonnes facultatives : si NetSuite refuse l'une d'elles en recherche, la page s'affiche sans elle
        let optional = [CONFIG.INCOTERM_FIELD, EINVOICE_FIELD, EMAIL_FIELD];
        const readInfo = () => search.create({
            type: search.Type.TRANSACTION,
            filters: [['internalid', 'anyof', rows.map((r) => str(r.getValue({ name: F.tran })))], 'AND', ['mainline', 'is', 'T']],
            columns: ['tranid', 'trandate', 'entity', 'subsidiary', 'postingperiod', 'shipcountry', ...optional]
        }).run().each((t) => {
            const isInvoice = t.recordType === record.Type.INVOICE;
            if (isInvoice && closed.has(str(t.getValue({ name: 'postingperiod' })))) { hidden++; return true; }
            // '?' = champ non lisible ; case à cocher = Oui / Non ; liste = libellé
            const read = (name) => {
                if (!optional.includes(name)) return '?';
                const value = t.getValue({ name });
                if (value === true || value === 'T') return 'Oui';
                if (value === false || value === 'F') return 'Non';
                return str(t.getText({ name }) || value);
            };
            info[t.id] = {
                number: t.getValue({ name: 'tranid' }), date: t.getValue({ name: 'trandate' }), isoDate: isoDate(t.getValue({ name: 'trandate' })),
                customer: t.getText({ name: 'entity' }), subsidiary: t.getText({ name: 'subsidiary' }),
                country: str(t.getText({ name: 'shipcountry' })),
                incoterm: read(CONFIG.INCOTERM_FIELD),
                einvoice: isInvoice ? read(EINVOICE_FIELD) : null,
                email: isInvoice ? read(EMAIL_FIELD) : null
            };
            return true;
        });
        for (;;) {
            try {
                readInfo();
                break;
            } catch (e) {
                if (e.name !== 'SSS_INVALID_SRCH_COL' || !optional.length) throw e;
                const left = optional.filter((name) => !str(e.message).includes(name));
                optional = left.length < optional.length ? left : [];
            }
        }
        return {
            truncated: rows.length === LIMIT,
            closed: hidden,
            // Ni les transactions supprimées, ni les factures d'une période clôturée
            rows: rows.filter((r) => info[r.getValue({ name: F.tran })]).map((r) => {
                const id = str(r.getValue({ name: F.tran }));
                return {
                    id, ...info[id], type: r.getValue({ name: F.tranType }), status: r.getValue({ name: F.status }),
                    detail: r.getValue({ name: F.detail }), comment: r.getValue({ name: F.comment }), user: r.getValue({ name: F.user })
                };
            })
        };
    };

    return { STATE, find, active, isClosedPeriod, closedPeriods, isIgnored, sync, legalValue, legalField, writeResult, applyFixes, isEditableSo, correct, ignore, reopen, list };
});
