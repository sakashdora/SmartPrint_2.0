// Printer choice for a job, and the owner's setup checklist.
import { icon } from './ui.js';

export const printerName = device => device.display_name || device.name;

// Why this printer cannot take a job with these options right now, or '' when it can.
export function printerBlocker(device, options = {}) {
  if (options.color === 'color' && !Number(device.color)) return 'black and white only';
  if (options.duplex && !Number(device.duplex)) return 'one-sided only';
  return device.health?.claimable ? '' : (device.health?.label || 'not ready');
}

export function printerOptions(devices, options, escape) {
  return devices.filter(d => d.active).map(d => {
    const blocker = printerBlocker(d, options);
    return `<option value="${escape(d.id)}" ${blocker ? 'disabled' : ''}>${escape(printerName(d))}${d.machine_name ? ` · ${escape(d.machine_name)}` : ''}${blocker ? ` (${escape(blocker)})` : ''}</option>`;
  }).join('');
}

// Asks which printer should take a job. Resolves to { deviceId } (null = any ready printer) or null when dismissed.
export function choosePrinter({ order, devices, escape, title, submit }) {
  return new Promise(resolve => {
    const usable = devices.filter(d => d.active && d.id !== order.target_device_id && !printerBlocker(d, order.options));
    const dialog = document.createElement('dialog');
    dialog.className = 'crop-dialog printer-choice-dialog';
    dialog.setAttribute('aria-labelledby', 'printer-choice-title');
    dialog.innerHTML = `
      <form method="dialog">
        <h2 id="printer-choice-title">${escape(title)}</h2>
        <p class="muted">Order #${escape(order.id.slice(0, 8).toUpperCase())} · ${escape(order.file_name || 'document.pdf')}</p>
        <label class="field" style="margin:14px 0;">Printer
          <select name="device">
            <option value="">Any ready printer</option>
            ${printerOptions(devices, order.options, escape)}
          </select>
        </label>
        ${usable.length ? '' : '<p class="inline-error" role="status">No other printer can take this job right now. You can still let the next ready printer take it.</p>'}
        <div class="actions" style="display:flex;gap:10px;justify-content:flex-end;">
          <button type="button" class="secondary" data-dismiss>Cancel</button>
          <button type="submit" class="primary">${escape(submit)}</button>
        </div>
      </form>`;
    let answer = null;
    const select = dialog.querySelector('select');
    if (usable[0]) select.value = usable[0].id;
    dialog.querySelector('form').onsubmit = () => { answer = { deviceId: select.value || null }; };
    dialog.querySelector('[data-dismiss]').onclick = () => dialog.close();
    dialog.addEventListener('close', () => { dialog.remove(); resolve(answer); }, { once: true });
    document.body.appendChild(dialog);
    dialog.showModal();
  });
}

export function renderSetup(setup, escape) {
  if (!setup || setup.finished) return '';
  return `
    <section class="panel setup-card" aria-labelledby="setup-title">
      <div class="setup-head">
        <div>
          <h2 id="setup-title">Finish setting up your shop</h2>
          <p class="muted small">${setup.completed} of ${setup.total} steps done. Your progress is saved, so you can come back any time.</p>
        </div>
        <progress max="${Number(setup.total)}" value="${Number(setup.completed)}" aria-label="Setup progress"></progress>
      </div>
      <ol class="setup-steps">
        ${setup.steps.map(step => `
          <li class="${step.done ? 'is-done' : step.key === setup.next ? 'is-next' : ''}">
            <span class="setup-mark" aria-hidden="true">${step.done ? icon('check') : ''}</span>
            <div><strong>${escape(step.label)}</strong><small class="muted">${escape(step.detail || '')}</small></div>
            <span class="visually-hidden">${step.done ? 'Done' : 'Not done'}</span>
            ${!step.done && step.href ? `<a class="${step.key === setup.next ? 'primary' : 'secondary'} small" href="${escape(step.href)}" aria-label="Open: ${escape(step.label)}">Open</a>` : ''}
          </li>`).join('')}
      </ol>
    </section>`;
}
