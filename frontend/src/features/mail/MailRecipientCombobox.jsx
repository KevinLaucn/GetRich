import { Fragment, useId, useRef, useState } from 'react';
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

function RecipientIdentity({ address, names }) {
  const { name, email } = recipientIdentity(address, names);
  return <MailComposeIdentity name={name} email={email} />;
}

export function MailRecipientCombobox({ label, value = '', directory, names, onChange }) {
  const id = useId();
  const input = useRef(null);
  const anchor = useComboboxAnchor();
  const [pending, setPending] = useState('');
  const [invalid, setInvalid] = useState(false);
  const [open, setOpen] = useState(false);
  const highlighted = useRef(undefined);
  const addresses = mailRecipients(value);
  const existing = new Set(addresses.map(addressKey));
  const identities = { ...directory, ...names };
  const inputText = pending.trim();
  const query = inputText.toLowerCase();
  const known = Object.keys(directory);
  const candidate = inputText && addMailRecipients('', inputText) === inputText ? inputText : '';
  const items = [...new Set([...known, ...addresses, ...(candidate ? [candidate] : [])])];
  const suggestions = known.filter(
    (email) =>
      !existing.has(email) && `${identities[email]} ${email}`.toLowerCase().includes(query),
  );
  if (
    candidate &&
    !existing.has(addressKey(candidate)) &&
    !suggestions.some((address) => addressKey(address) === addressKey(candidate))
  )
    suggestions.unshift(candidate);

  function reset() {
    setPending('');
    setInvalid(false);
    input.current?.setCustomValidity('');
  }

  function commit(raw) {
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
        onItemHighlighted={(item) => {
          highlighted.current = item;
        }}
        onInputValueChange={(next, details) => {
          if (details.reason === 'input-change') {
            setPending(next);
            setInvalid(false);
            input.current?.setCustomValidity('');
          }
        }}
        onValueChange={(next, details) => {
          onChange(next.join(', '));
          if (details.reason === 'item-press') reset();
        }}
      >
        <div>
          <ComboboxChips ref={anchor} className="mx-compose-addresses">
            <ComboboxValue>
              {(values) => (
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
              onBlur={(event) => {
                if (inputText && !event.relatedTarget?.closest?.('[data-slot="combobox-content"]'))
                  commit(pending);
              }}
              onPaste={(event) => {
                const text = event.clipboardData.getData('text/plain');
                if (!/[,;\r\n]/.test(text) || pending) return;
                event.preventDefault();
                if (!commit(text)) setPending(text);
              }}
              onKeyDown={(event) => {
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
                )
                  return;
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
            {(address) => (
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
