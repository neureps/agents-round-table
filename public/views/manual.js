// Composition facade: core can validate the controller without a reverse import from it.
import { createManualController } from '../controllers/manual.js';
import { authIdentity } from '../shared/auth-identity.js';
import { api, toast } from '../shared/api.js';
import { $ } from '../shared/format.js';
import { ui } from '../ui.js';
import { manualRequest, manualSuggestion, renderManualBody } from './render-manual.js';
import { t } from '../i18n/index.js';
let controller;
export function configureManual({ refresh }) {
  controller?.dispose();
  controller = createManualController({ document, ui, $, api, toast, refresh, identity: () => authIdentity(ui), manualRequest, manualSuggestion, renderManualBody });
  return controller;
}
export function openManual(criterionId) {
  if (!controller) throw Error(t('goals.manual.notConnected'));
  return controller.openManual(criterionId);
}
export function validateManual() { controller?.validateManual(); }
