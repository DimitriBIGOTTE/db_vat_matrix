/**
 * VAT Matrix - page de traitement des alertes : corriger, ignorer, réactiver, relancer l'audit.
 * @NApiVersion 2.1
 * @NScriptType Suitelet
 * @NModuleScope SameAccount
 */
define(['N/ui/serverWidget', 'N/file', 'N/record', 'N/runtime', 'N/task', 'N/url', 'N/log', './db_vat_matrix_lib', './db_vat_alerts'],
    (serverWidget, file, record, runtime, task, url, log, lib, alerts) => {

        const PAGE = 'SuiteScripts/db_vat_matrix/db_vat_page.html';

        const canFixInvoices = () => lib.isTrue(runtime.getCurrentScript().getParameter({ name: 'custscript_db_vat_fix_invoices' }));

        const actions = {
            list: (p) => {
                const state = p.state === alerts.STATE.IGNORED ? alerts.STATE.IGNORED : alerts.STATE.OPEN;
                const data = alerts.list(state);
                data.rows.forEach((r) => {
                    r.url = url.resolveRecord({ recordType: r.type, recordId: r.id });
                    r.canFix = r.status === lib.STATUS.WRONG && (r.type === record.Type.SALES_ORDER || canFixInvoices());
                });
                data.unknownCountries = [...new Set(lib.loadMatrix().flatMap((r) => r.unknownCountries))];
                return data;
            },
            correct: (p) => {
                if (![record.Type.SALES_ORDER, record.Type.INVOICE].includes(p.type)) throw new Error('Type de transaction non géré.');
                const out = alerts.correct(p.type, p.id, canFixInvoices());
                log.audit({ title: `Correction ${p.type} ${p.id} par ${runtime.getCurrentUser().name}`, details: out.message });
                return out;
            },
            ignore: (p) => alerts.ignore(p.id, p.comment),
            reopen: (p) => alerts.reopen(p.id),
            audit: () => {
                task.create({
                    taskType: task.TaskType.MAP_REDUCE,
                    scriptId: 'customscript_db_vat_matrix_audit',
                    deploymentId: 'customdeploy_db_vat_matrix_audit'
                }).submit();
                return { done: true, message: 'Audit lancé. Actualisez la page dans quelques minutes.' };
            }
        };

        const onRequest = ({ request, response }) => {
            if (request.method === 'GET') {
                const form = serverWidget.createForm({ title: 'VAT Matrix - Alertes TVA' });
                form.addField({ id: 'custpage_page', type: serverWidget.FieldType.INLINEHTML, label: ' ' })
                    .defaultValue = file.load({ id: PAGE }).getContents();
                response.writePage(form);
                return;
            }
            let out;
            try {
                // Un formulaire d'un autre site ne peut pas envoyer ce type de contenu
                const headers = request.headers;
                const type = Object.keys(headers).filter((h) => h.toLowerCase() === 'content-type').map((h) => headers[h])[0] || '';
                if (!String(type).toLowerCase().includes('application/json')) throw new Error('Requête refusée.');
                const p = JSON.parse(request.body);
                if (!Object.prototype.hasOwnProperty.call(actions, p.action)) throw new Error('Action inconnue.');
                if (['correct', 'ignore', 'reopen'].includes(p.action) && !/^\d+$/.test(String(p.id))) throw new Error('Transaction invalide.');
                out = actions[p.action](p);
            } catch (e) {
                log.error({ title: 'VAT Matrix - page', details: e });
                out = { done: false, error: true, message: String(e.message || e) };
            }
            response.setHeader({ name: 'Content-Type', value: 'application/json; charset=utf-8' });
            response.write({ output: JSON.stringify(out) });
        };

        return { onRequest };
    });
