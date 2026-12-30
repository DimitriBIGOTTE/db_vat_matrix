/**
 * VAT Matrix - User Event à déployer sur Sales Order et Invoice.
 *  - Ne traite que les transactions couvertes par une règle de la matrice.
 *  - Sales Order : applique le tax code de la matrice, sauf si l'alerte a été ignorée.
 *  - Invoice     : contrôle uniquement ; blocage de l'enregistrement en option.
 * @NApiVersion 2.1
 * @NScriptType UserEventScript
 * @NModuleScope SameAccount
 */
define(['N/record', 'N/runtime', 'N/log', 'N/ui/message', './db_vat_matrix_lib', './db_vat_alerts'], (record, runtime, log, message, lib, alerts) => {

    const { BODY, STATUS, isTrue, str } = lib;
    const P_AUTOFIX = 'custscript_db_vat_autofix';
    const P_BLOCK = 'custscript_db_vat_block_invoice';

    const param = (name) => isTrue(runtime.getCurrentScript().getParameter({ name }));

    // Bandeau d'alerte en consultation
    const beforeLoad = (context) => {
        const rec = context.newRecord;
        if (context.type === context.UserEventType.COPY) {
            // Une copie ne doit pas hériter du résultat du contrôle
            [BODY.status, BODY.detail].forEach((fieldId) => rec.setValue({ fieldId, value: '' }));
            rec.setValue({ fieldId: BODY.override, value: false });
            return;
        }
        if (context.type !== context.UserEventType.VIEW) return;
        const status = str(rec.getValue({ fieldId: BODY.status }));
        if (![STATUS.WRONG, STATUS.CONFLICT, STATUS.MISSING, STATUS.ERROR].includes(status)) return;
        if (status !== STATUS.ERROR) {
            const alert = alerts.find(rec.id);
            if (alert && alert.state !== alerts.STATE.OPEN) return; // ignorée ou réglée depuis la page
        }
        const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/\r?\n/g, '<br>');
        context.form.addPageInitMessage({
            type: [STATUS.WRONG, STATUS.ERROR].includes(status) ? message.Type.ERROR : message.Type.WARNING,
            title: `Contrôle TVA : ${status}`,
            message: esc(str(rec.getValue({ fieldId: BODY.detail })))
        });
    };

    // Blocage optionnel des factures dont le tax code contredit la matrice
    const beforeSubmit = (context) => {
        const T = context.UserEventType;
        const rec = context.newRecord;
        if (rec.type !== record.Type.INVOICE || ![T.CREATE, T.EDIT, T.COPY].includes(context.type)) return;
        if (!param(P_BLOCK) || isTrue(rec.getValue({ fieldId: BODY.override }))) return;

        let res;
        try {
            if (alerts.isClosedPeriod(rec)) return;
            res = lib.evaluate(rec, lib.loadMatrix());
            if (rec.id && res && res.status === STATUS.WRONG && alerts.isIgnored(alerts.find(rec.id), res)) return;
        } catch (e) {
            log.error({ title: 'VAT Matrix - contrôle facture', details: e }); // une panne du contrôle ne bloque pas la facturation
            return;
        }
        if (res && res.status === STATUS.WRONG) {
            throw new Error(`Facture bloquée - tax code différent de la VAT Matrix.\n${res.detail}`);
        }
    };

    const process = (type, id) => {
        const rec = record.load({ type, id, isDynamic: true });
        if (alerts.isClosedPeriod(rec)) return; // facture d'une période clôturée : on n'y touche plus
        const alert = alerts.find(id);
        if (isTrue(rec.getValue({ fieldId: BODY.override }))) {
            alerts.writeResult(rec, STATUS.FORCED, '');
            alerts.sync(type, id, null, alert);
            return;
        }
        const matrix = lib.loadMatrix();
        const res = lib.evaluate(rec, matrix);
        if (!res) {
            // Hors matrice : on retire seulement ce qu'un contrôle précédent aurait laissé
            alerts.writeResult(rec, '', '', alerts.legalValue(rec, null, matrix));
            alerts.sync(type, id, null, alert);
            return;
        }
        if (alerts.isIgnored(alert, res)) {
            alerts.writeResult(rec, STATUS.IGNORED, res.detail);
            return;
        }
        if (res.fixes.length && param(P_AUTOFIX) && alerts.isEditableSo(rec)) {
            alerts.applyFixes(rec, res, matrix);
            const after = lib.evaluate(record.load({ type, id }), matrix);
            alerts.sync(type, id, after, alert);
            return;
        }
        alerts.writeResult(rec, res.status, res.detail, alerts.legalValue(rec, res, matrix));
        alerts.sync(type, id, res, alert);
    };

    const afterSubmit = (context) => {
        const T = context.UserEventType;
        if (![T.CREATE, T.EDIT, T.XEDIT, T.COPY, T.APPROVE].includes(context.type)) return;
        const { type, id } = context.newRecord;
        try {
            process(type, id);
        } catch (e) {
            log.error({ title: `VAT Matrix - ${type} ${id}`, details: e });
            try {
                record.submitFields({
                    type, id,
                    values: { [BODY.status]: STATUS.ERROR, [BODY.detail]: str(e.message || e) },
                    options: { ignoreMandatoryFields: true }
                });
            } catch (e2) {
                log.error({ title: `VAT Matrix - statut non écrit ${type} ${id}`, details: e2 });
            }
        }
    };

    return { beforeLoad, beforeSubmit, afterSubmit };
});
