import { normalizeOrigin } from '../core/browser';
import { el, field, lines, nextFieldId, textarea } from './dom';

export interface OriginsFieldOptions {
  label: string;
  values: string[];
  rows?: number;
  placeholder: string;
  hint: string;
  onChange: (next: string[]) => void;
}

/**
 * Shared origin-list textarea used by Shortcuts and Live checking.
 * Names unparseable lines live (aria-live) and normalises valid entries on blur.
 */
export function renderOriginsField(options: OriginsFieldOptions): HTMLElement {
  const problems = el('p', {
    class: 'field__hint field__hint--error',
    id: `${nextFieldId()}-problems`,
    attrs: { role: 'status', 'aria-live': 'polite' },
  });

  // Runs on every key: the live region is written only when its words change,
  // and the field points at it only while it names a problem.
  const validate = (raw: string): void => {
    const unusable = lines(raw).filter((line) => normalizeOrigin(line) === null);
    const text = unusable.length
      ? `Not a site address, so ${unusable.length === 1 ? 'it' : 'they'} will be ignored: ${unusable.join(', ')}`
      : '';
    if (problems.textContent !== text) problems.textContent = text;
    box.setAttribute('aria-invalid', String(text !== ''));
    const ids = (box.getAttribute('aria-describedby') ?? '').split(/\s+/).filter((id) => id && id !== problems.id);
    if (text) ids.push(problems.id);
    if (ids.length) box.setAttribute('aria-describedby', ids.join(' '));
    else box.removeAttribute('aria-describedby');
  };

  const box = textarea(options.values.join('\n'), {
    rows: options.rows ?? 3,
    placeholder: options.placeholder,
    on: {
      input: (e) => {
        const raw = (e.target as HTMLTextAreaElement).value;
        options.onChange(lines(raw));
        validate(raw);
      },
      blur: (e) => {
        const node = e.target as HTMLTextAreaElement;
        const rawLines = lines(node.value);
        const cleaned = [...new Set(rawLines.map(normalizeOrigin).filter((o): o is string => !!o))];
        const unusable = rawLines.filter((line) => normalizeOrigin(line) === null);
        node.value = [...cleaned, ...unusable].join('\n');
        options.onChange(cleaned);
        validate(node.value);
      },
    },
  });

  const wrapped = field(options.label, box, options.hint);
  validate(box.value);

  return el('div', {}, wrapped, problems);
}
