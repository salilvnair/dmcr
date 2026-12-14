import { useEffect, useRef, useState } from 'react';
import { EditorView, ResizablePanelView } from '@salilvnair/dui';
import './SqlEditor.css';

type Props = {
  value: string;
  onChange: (val: string) => void;
  onBlur?: () => void;
  placeholder?: string;
  className?: string;
  /** shown, not typed into (e.g. the previous definition DMCR found) */
  readOnly?: boolean;
  /** starting height in px (drag the bottom edge to change it) */
  height?: number;
};

/** The parts of Monaco's editor used here */
type CodeEditor = {
  getValue(): string;
  setValue(v: string): void;
  getModel(): { getFullModelRange(): unknown } | null;
  executeEdits(source: string, edits: { range: unknown; text: string }[]): void;
  pushUndoStop(): void;
  onDidBlurEditorText?: (cb: () => void) => void;
};

/**
 * Editable SQL: the dui code editor (Monaco), so the caret, arrow keys and selection are the
 * editor's own. (It was a transparent textarea over a highlighted copy, which drifted apart:
 * the caret and the selection sat beside the text.) It types like a plain field: no auto-closed
 * brackets or quotes, no auto-indent (what you type is what you get), Enter starts a new line, Tab accepts a suggestion.
 */
export default function SqlEditor({ value, onChange, onBlur, placeholder, className, readOnly, height = 300 }: Props) {
  // the editor keeps its first blur callback: call the latest one through a ref
  const blurRef = useRef(onBlur);
  useEffect(() => { blurRef.current = onBlur; }, [onBlur]);

  // What you type goes out; only text set from outside (a prefill, a reset) goes in. Handing every `value` back to
  // Monaco wrote an older text over newer keystrokes when the page rendered slower than you typed.
  const editorRef = useRef<CodeEditor | null>(null);
  const sentRef = useRef<string[]>([]);      // typed texts the page has not rendered yet, oldest first
  const settingRef = useRef(false);
  const [initial, setInitial] = useState(value);
  useEffect(() => {
    const editor = editorRef.current;
    if (!editor) { setInitial(value); return; }
    if (editor.getValue() === value) { sentRef.current = []; return; }
    const i = sentRef.current.indexOf(value);
    if (i >= 0) { sentRef.current.splice(0, i + 1); return; }
    sentRef.current = [];
    settingRef.current = true;
    const model = editor.getModel();
    if (readOnly || !model) editor.setValue(value);
    else { editor.pushUndoStop(); editor.executeEdits('dmcr', [{ range: model.getFullModelRange(), text: value }]); editor.pushUndoStop(); }
    settingRef.current = false;
  }, [value, readOnly]);
  const typed = (v: string) => {
    if (settingRef.current) return;
    if (editorRef.current) sentRef.current.push(v);
    onChange(v);
  };
  return (
    <div className={`sql-editor${className ? ' ' + className : ''}`}>
      {/* drag the bottom edge to make it as tall as you need */}
      <ResizablePanelView defaultHeight={height} minHeight={140} maxHeight={4000}>
      <EditorView
        value={initial}
        onChange={typed}
        language="sql"
        readOnly={readOnly}
        height="100%"
        fontSize={12.5}
        wordWrap
        placeholder={placeholder}
        editorOptions={{ minimap: false, scrollBeyondLastLine: false, acceptSuggestionOnEnter: 'off', autoClosing: false, autoIndent: 'none' }}
        onEditorMount={(editor: CodeEditor) => {
          editorRef.current = editor;
          editor.onDidBlurEditorText?.(() => blurRef.current?.());
        }}
      />
      </ResizablePanelView>
    </div>
  );
}
