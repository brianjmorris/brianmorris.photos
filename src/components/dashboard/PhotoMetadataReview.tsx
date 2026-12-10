import { useEffect, useId, useRef, useState } from 'react';
import { cleanTagName, normalizeTagName } from '../../catalogue/model.ts';
import type {
  MetadataReviewFields,
  MetadataReviewPhoto,
} from '../../catalogue/photo-metadata-review.ts';
import './PhotoMetadataReview.css';

type FieldKey = Exclude<keyof MetadataReviewFields, 'tags'>;
const fields: { key: FieldKey; label: string }[] = [
  { key: 'collections', label: 'Collections' },
  { key: 'caption', label: 'Caption' },
  { key: 'location', label: 'Location' },
];

interface FieldEdit {
  value: string;
  fromSuggestion: boolean;
  cleared: boolean;
}

interface TagTile {
  name: string;
  source: 'existing' | 'suggested' | 'new';
  state: 'included' | 'offered' | 'removed';
}

interface PhotoEdit {
  fields?: Partial<Record<FieldKey, FieldEdit>>;
  tags?: TagTile[];
}

function fieldValue(value?: string | string[]) {
  return Array.isArray(value) ? value.join('\n') : (value ?? '');
}

function provenance(existing: string, suggested: string, edit: FieldEdit) {
  const value = edit.value.trim();
  if (!value) return null;
  if (value === existing.trim()) return 'Existing, unmodified';
  if (value === suggested.trim()) return 'Suggested';
  if (edit.cleared || (!existing.trim() && !edit.fromSuggestion)) return 'New';
  return edit.fromSuggestion ? 'Modified suggestion' : 'Modified from previous';
}

function initialTags(photo: MetadataReviewPhoto) {
  const tags = new Map<string, TagTile>();
  for (const name of photo.current.tags)
    tags.set(normalizeTagName(name), {
      name,
      source: 'existing',
      state: 'included',
    });
  for (const name of photo.suggested?.tags ?? []) {
    const key = normalizeTagName(name);
    if (!tags.has(key))
      tags.set(key, { name, source: 'suggested', state: 'offered' });
  }
  return [...tags.values()];
}

function TagEditor({
  tags,
  onChange,
}: {
  tags: TagTile[];
  onChange: (tags: TagTile[]) => void;
}) {
  const inputId = useId();
  const [input, setInput] = useState('');
  const [error, setError] = useState('');
  function add() {
    try {
      const name = cleanTagName(input);
      const key = normalizeTagName(name);
      const match = tags.findIndex((tag) => normalizeTagName(tag.name) === key);
      if (match < 0)
        onChange([...tags, { name, source: 'new', state: 'included' }]);
      else
        onChange(
          tags.map((tag, index) =>
            index === match ? { ...tag, state: 'included' } : tag,
          ),
        );
      setInput('');
      setError('');
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : 'Enter a valid tag name.',
      );
    }
  }
  return (
    <div className="metadata-tags">
      <ul aria-label="Review tags">
        {tags.map((tag, index) => {
          const included = tag.state === 'included';
          const label =
            tag.state === 'removed'
              ? 'Removed'
              : tag.state === 'offered'
                ? 'Suggested'
                : tag.source === 'existing'
                  ? 'Existing'
                  : tag.source === 'suggested'
                    ? 'Suggested · Added'
                    : 'New';
          return (
            <li key={normalizeTagName(tag.name)}>
              <button
                type="button"
                className="metadata-tag"
                data-source={tag.source}
                data-state={tag.state}
                aria-label={`${tag.name}, ${label}. ${included ? 'Remove tag' : 'Add tag'}`}
                onClick={() =>
                  onChange(
                    tags.map((item, i) =>
                      i === index
                        ? { ...item, state: included ? 'removed' : 'included' }
                        : item,
                    ),
                  )
                }
              >
                <span>{tag.name}</span>
                <small>{label}</small>
              </button>
            </li>
          );
        })}
      </ul>
      <div className="metadata-tag-entry">
        <label className="metadata-sr-only" htmlFor={inputId}>
          New tag
        </label>
        <input
          id={inputId}
          type="text"
          value={input}
          placeholder="New tag"
          maxLength={120}
          onChange={(event) => {
            setInput(event.currentTarget.value);
            setError('');
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault();
              if (input.trim()) add();
            }
          }}
        />
        <button type="button" disabled={!input.trim()} onClick={add}>
          Add tag
        </button>
      </div>
      {error && <p role="alert">{error}</p>}
    </div>
  );
}

export default function PhotoMetadataReview({
  photos,
}: {
  photos: MetadataReviewPhoto[];
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const [selection, setSelection] = useState<MetadataReviewPhoto[]>([]);
  const [index, setIndex] = useState(0);
  const [edits, setEdits] = useState<Record<string, PhotoEdit>>({});
  const photo = selection[index];
  const edit = photo ? edits[photo.id] : undefined;

  function changeField(
    photo: MetadataReviewPhoto,
    key: FieldKey,
    value: string,
  ) {
    const existing = fieldValue(photo.current[key]).trim();
    const suggested = fieldValue(photo.suggested?.[key]).trim();
    setEdits((current) => {
      const previous = current[photo.id]?.fields?.[key];
      const text = value.trim();
      const fromSuggestion =
        text && text === existing
          ? false
          : Boolean(text && text === suggested) ||
            previous?.fromSuggestion === true;
      return {
        ...current,
        [photo.id]: {
          ...current[photo.id],
          fields: {
            ...current[photo.id]?.fields,
            [key]: {
              value,
              fromSuggestion,
              cleared: previous?.cleared === true || !text,
            },
          },
        },
      };
    });
  }

  useEffect(() => {
    function readSelection() {
      const checked = document.querySelectorAll<HTMLInputElement>(
        'input[form="library-bulk"][name="photos"]:checked',
      );
      const selected = new Set(
        Array.from(checked, (input) => input.value.split(':')[0]),
      );
      setSelection(photos.filter(({ id }) => selected.has(id)));
    }
    document.addEventListener('photo-library-selection', readSelection);
    readSelection();
    return () =>
      document.removeEventListener('photo-library-selection', readSelection);
  }, [photos]);

  return (
    <>
      <button
        type="button"
        className="metadata-review-open"
        aria-haspopup="dialog"
        disabled={!selection.length}
        onClick={() => {
          setIndex(0);
          setEdits({});
          dialog.current?.showModal();
        }}
      >
        Suggest Metadata
      </button>
      <dialog
        ref={dialog}
        className="metadata-review"
        aria-labelledby={titleId}
      >
        <header>
          <h2 id={titleId}>Suggest Metadata</h2>
          <p>Sample suggestions · Preview only</p>
        </header>
        {photo && (
          <>
            <div className="metadata-review-photo">
              {photo.thumbnail && (
                <img src={photo.thumbnail} alt="" width="96" height="72" />
              )}
              <div>
                <h3>{photo.title}</h3>
                <p role="status">
                  Photo {index + 1} of {selection.length}
                </p>
              </div>
            </div>
            <table>
              <thead>
                <tr>
                  <th scope="col">Field</th>
                  <th scope="col">Review value</th>
                  <th scope="col">Sample suggestion</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <th scope="row">Tags</th>
                  <td colSpan={2}>
                    <TagEditor
                      key={photo.id}
                      tags={edit?.tags ?? initialTags(photo)}
                      onChange={(tags) =>
                        setEdits((current) => ({
                          ...current,
                          [photo.id]: { ...current[photo.id], tags },
                        }))
                      }
                    />
                  </td>
                </tr>
                {fields.map(({ key, label }) => {
                  const existing = fieldValue(photo.current[key]);
                  const suggested = fieldValue(photo.suggested?.[key]);
                  const field = edit?.fields?.[key] ?? {
                    value: existing,
                    fromSuggestion: false,
                    cleared: false,
                  };
                  const origin = provenance(existing, suggested, field);
                  return (
                    <tr key={key} data-field={key}>
                      <th scope="row">{label}</th>
                      <td>
                        <textarea
                          aria-label={label}
                          value={field.value}
                          rows={key === 'caption' ? 3 : 2}
                          placeholder={
                            key === 'collections'
                              ? 'One collection per line'
                              : undefined
                          }
                          onChange={(event) =>
                            changeField(photo, key, event.currentTarget.value)
                          }
                        />
                        {origin && (
                          <small className="metadata-provenance" role="status">
                            {origin}
                          </small>
                        )}
                        {field.value !== existing && (
                          <button
                            className="metadata-field-action"
                            type="button"
                            onClick={() => changeField(photo, key, existing)}
                          >
                            Restore existing
                          </button>
                        )}
                      </td>
                      <td>
                        {suggested ? (
                          <>
                            <p className="metadata-suggested-value">
                              {suggested}
                            </p>
                            <small className="metadata-provenance">
                              Suggested
                            </small>
                            <button
                              type="button"
                              className="metadata-field-action"
                              disabled={field.value === suggested}
                              onClick={() => changeField(photo, key, suggested)}
                            >
                              Use suggestion
                            </button>
                          </>
                        ) : (
                          '—'
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </>
        )}
        <footer>
          <button
            type="button"
            disabled={index === 0}
            onClick={() => setIndex(index - 1)}
          >
            Previous
          </button>
          <button
            type="button"
            disabled={index + 1 >= selection.length}
            onClick={() => setIndex(index + 1)}
          >
            Next
          </button>
          <button type="button" onClick={() => dialog.current?.close()}>
            Close
          </button>
        </footer>
      </dialog>
    </>
  );
}
