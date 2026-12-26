import {
  Fragment,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type FocusEvent,
  type KeyboardEvent,
} from 'react';
import { MailComposeIdentity } from './MailComposeIdentity';
import {
  Combobox,
  ComboboxChip,
  ComboboxChips,
  ComboboxChipsInput,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxItem,
  ComboboxList,
  ComboboxValue,
  useComboboxAnchor,
} from '@/components/ui/combobox';
import {
  addMailRecipients,
  addressKey,
  mailRecipients,
  recipientIdentity,
} from './mail-recipients';

const invalidMessage = '请输入有效的邮箱地址。';

function RecipientIdentity({
  address,
  names,
}: {
  address: string;
  names: Record<string, string>;
}) {
  const { name, email } = recipientIdentity(address, names);
  return <MailComposeIdentity name={name} email={email} />;
}

export interface MailRecipientComboboxProps {
  label: string;
  value?: string;
  pendingValue?: string;
  directory: Record<string, string>;
  names?: Record<string, string>;
  onChange: (value: string) => void;
  onPendingChange?: (value: string) => void;
}

export function MailRecipientCombobox({
  label,
  value = '',
  pendingValue = '',
  directory,
  names,
  onChange,
  onPendingChange,
}: MailRecipientComboboxProps) {
  const id = useId();
  const input = useRef<HTMLInputElement | null>(null);
  const anchor = useComboboxAnchor();
  const [pending, setPending] = useState(pendingValue);
  useEffect(() => {
    setPending((current) => (current === pendingValue ? current : pendingValue));
  }, [pendingValue]);
  const [invalid, setInvalid] = useState(false);
  const [open, setOpen] = useState(false);
  const highlighted = useRef<string | undefined>(undefined);
  // Base UI synchronizes controlled collections in a layout effect.
  // Keep their identity stable when preselected recipients mount in a reply.
  const addresses = useMemo(() => mailRecipients(value), [value]);
  const identities = useMemo(() => ({ ...directory, ...names }), [directory, names]);
  const inputText = pending.trim();
  const { items, suggestions } = useMemo(() => {
    const existing = new Set(addresses.map(addressKey));
    const query = inputText.toLowerCase();
    const known = Object.keys(directory);
    const candidate = inputText && addMailRecipients('', inputText) === inputText ? inputText : '';
    const options = [...new Set([...known, ...addresses, ...(candidate ? [candidate] : [])])];
    const filtered = known.filter(
      (email) =>
        !existing.has(email) && `${identities[email] ?? ''} ${email}`.toLowerCase().includes(query),
    );
    if (
      candidate &&
      !existing.has(addressKey(candidate)) &&
      !filtered.some((address) => addressKey(address) === addressKey(candidate))
    ) {
      filtered.unshift(candidate);
    }
    return { items: options, suggestions: filtered };
  }, [addresses, directory, identities, inputText]);

  function reset(): void {
    setPending('');
    onPendingChange?.('');
    setInvalid(false);
    input.current?.setCustomValidity('');
  }

  function commit(raw: string): boolean {
    const next = addMailRecipients(value, raw);
    if (next === null) {
      setInvalid(true);
      input.current?.setCustomValidity(invalidMessage);
      return false;
    }
    onChange(next);
    reset();
    return true;
  }

  return (
    <div className="mx-compose-address-row">
      <label htmlFor={id} className="mx-compose-field-label">
        {label}
      </label>
      <Combobox
        multiple
        autoHighlight
        items={items}
        filteredItems={suggestions}
        value={addresses}
        inputValue={pending}
        open={open}
        onOpenChange={setOpen}
        onItemHighlighted={(item: string | undefined) => {
          highlighted.current = item;
        }}
        onInputValueChange={(next: string, details: { reason?: string }) => {
          if (details.reason === 'input-change') {
            setPending(next);
            onPendingChange?.(next);
            setInvalid(false);
            input.current?.setCustomValidity('');
          }
        }}
        onValueChange={(next: string[], details: { reason?: string }) => {
          onChange(next.join(', '));
          if (details.reason === 'item-press') reset();
        }}
      >
        <div>
          <ComboboxChips ref={anchor} className="mx-compose-addresses">
            <ComboboxValue>
              {(values: string[]) => (
                <Fragment>
                  {values.map((address) => (
                    <ComboboxChip
                      key={address}
                      className="mx-compose-pill"
                      removeLabel={`移除${label}：${address}`}
                    >
                      <RecipientIdentity address={address} names={identities} />
                    </ComboboxChip>
                  ))}
                </Fragment>
              )}
            </ComboboxValue>
            <ComboboxChipsInput
              ref={input}
              id={id}
              className="mx-compose-inline-input mx-compose-recipient-input"
              aria-label={label}
              aria-invalid={invalid || undefined}
              onBlur={(event: FocusEvent<HTMLInputElement>) => {
                const related = event.relatedTarget;
                if (
                  inputText &&
                  !(related instanceof Element && related.closest('[data-slot="combobox-content"]'))
                ) {
                  commit(pending);
                }
              }}
              onPaste={(event: ClipboardEvent<HTMLInputElement>) => {
                const text = event.clipboardData.getData('text/plain');
                if (!/[,;\r\n]/.test(text) || pending) return;
                event.preventDefault();
                if (!commit(text)) setPending(text);
              }}
              onKeyDown={(
                event: KeyboardEvent<HTMLInputElement> & { preventBaseUIHandler?: () => void },
              ) => {
                if (event.nativeEvent.isComposing) {
                  event.preventBaseUIHandler?.();
                  return;
                }
                if (event.key === 'Escape' && !open) event.preventBaseUIHandler?.();
                const delimiter =
                  [',', ';'].includes(event.key) && addMailRecipients(value, pending) !== null;
                if (!delimiter && event.key !== 'Enter') return;
                if (
                  !delimiter &&
                  open &&
                  highlighted.current &&
                  suggestions.includes(highlighted.current)
                ) {
                  return;
                }
                event.preventDefault();
                event.preventBaseUIHandler?.();
                if (inputText) commit(pending);
              }}
            />
          </ComboboxChips>
          {invalid && <small role="status">{invalidMessage}</small>}
        </div>
        <ComboboxContent anchor={anchor}>
          <ComboboxEmpty>{inputText ? '没有匹配的收件人' : '暂无可选联系人'}</ComboboxEmpty>
          <ComboboxList>
            {(address: string) => (
              <ComboboxItem key={address} value={address}>
                <RecipientIdentity address={address} names={identities} />
              </ComboboxItem>
            )}
          </ComboboxList>
        </ComboboxContent>
      </Combobox>
    </div>
  );
}
