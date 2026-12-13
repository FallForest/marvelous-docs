'use client';

import type { JSONContent } from '@tiptap/core';
import { EditorContent, useEditor } from '@tiptap/react';
import { PenLine } from 'lucide-react';
import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';

import AiWritingRewrite from './AiWritingRewrite';
import { EditorCommandButton } from '../editor/EditorToolbar';
import ArtIcon from '../ui/ArtIcon';
import { buildEditorExtensions } from '../../lib/editor';
import { createEditorNodeViews } from '../editor/editor-node-views';
import { dispatchIsolatedEdit } from '../../lib/editor/history';
import type { AiWritingRewriteSettings } from '../../lib/ai/writing-rewrite';
import {
  captureWritingSelection,
  replaceWritingSelection,
  type WritingSelection,
} from '../../lib/ai/writing-selection';
import type { DocJson } from '../../lib/types';

export type AiWritingBodyHandle = {
  read: () => { content: DocJson; empty: boolean } | null;
  replace: (content: DocJson) => boolean;
};

type AiWritingBodyProps = {
  initial: DocJson;
  locked: boolean;
  onEmptyChange: (empty: boolean) => void;
  onDocumentChange?: () => void;
  onBeforeRewrite?: () => void;
  rewriteSettings?: AiWritingRewriteSettings;
  preview?: boolean;
};

/**
 * The draft toolbar offers the same commands the document toolbar declares, in
 * reading order. It is deliberately a short list: a draft is a passage, so
 * history, two marks and the structures that fit a passage are enough, and the
 * shared button inherits the editor's own labels, icons and availability.
 */
const DRAFT_COMMAND_IDS = ['undo', 'redo', 'bold', 'italic', 'h2', 'bullet', 'ordered'] as const;

const AiWritingBody = forwardRef<AiWritingBodyHandle, AiWritingBodyProps>(
  function AiWritingBody({ initial, locked, onEmptyChange, onDocumentChange, onBeforeRewrite, rewriteSettings, preview = false }, ref) {
    const onEmptyChangeRef = useRef(onEmptyChange);
    const onDocumentChangeRef = useRef(onDocumentChange);
    // The captured target is a snapshot of one range; the live doc stays untouched
    // until the user explicitly applies a rewrite.
    const [rewriteTarget, setRewriteTarget] = useState<WritingSelection | null>(null);

    useEffect(() => {
      onEmptyChangeRef.current = onEmptyChange;
    }, [onEmptyChange]);

    useEffect(() => {
      onDocumentChangeRef.current = onDocumentChange;
    }, [onDocumentChange]);

    const editor = useEditor({
      extensions: buildEditorExtensions({ placeholder: '从这里开始修改…', ...createEditorNodeViews({ showBlockMenu: false }) }),
      // DocJson.doc is the Tiptap JSON document; it is wider than JSONContent only
      // because it has to stay a plain Record on the wire.
      content: initial.doc as JSONContent,
      editable: !locked && !preview,
      editorProps: {
        attributes: preview ? { class: 'tiptap-content ai-writing-body' } : {
          class: 'tiptap-content ai-writing-body',
          role: 'textbox',
          'aria-multiline': 'true',
          'aria-label': '稿件正文',
        },
      },
      onCreate: ({ editor: instance }) => {
        onEmptyChangeRef.current(instance.isEmpty);
      },
      onUpdate: ({ editor: instance, transaction }) => {
        onEmptyChangeRef.current(instance.isEmpty);
        // Selection-only transactions (focus, cursor moves, edit locks) carry no doc
        // change, so autosave must not be triggered by them.
        if (transaction.docChanged) onDocumentChangeRef.current?.();
      },
    });

    useEffect(() => {
      if (editor && !editor.isDestroyed) editor.setEditable(!locked && !preview);
    }, [editor, locked, preview]);

    useImperativeHandle(ref, () => ({
      read: () => {
        if (!editor || editor.isDestroyed) return null;
        return {
          // getJSON() always returns a ProseMirror doc node, so this satisfies
          // DocJson's Record<string, unknown> without widening the stored shape.
          content: { schemaVersion: 1, doc: editor.getJSON() as Record<string, unknown> },
          empty: editor.isEmpty,
        };
      },
      replace: (content) => {
        if (!editor || editor.isDestroyed || locked || preview) return false;
        const { state } = editor;
        const target = state.schema.nodeFromJSON(content.doc);
        if (state.doc.eq(target)) return true;
        return dispatchIsolatedEdit(editor, state.tr.replaceWith(0, state.doc.content.size, target.content));
      },
    }), [editor, locked, preview]);

    if (!editor) return null;
    if (preview) return <div className="ai-writing-paper"><EditorContent editor={editor} /></div>;

    const focusEditor = () => {
      if (editor && !editor.isDestroyed) editor.commands.focus();
    };

    // useEditor re-renders on every transaction, so this reflects the live selection.
    const canCaptureRewrite =
      Boolean(rewriteSettings) && !locked && captureWritingSelection(editor.state) !== null;

    const closeRewrite = () => {
      setRewriteTarget(null);
      focusEditor();
    };

    const openRewrite = () => {
      if (!editor || editor.isDestroyed || locked) return;
      // Only capture coordinates and text; the source selection is never changed here.
      const target = captureWritingSelection(editor.state);
      if (!target) return;
      setRewriteTarget(target);
    };

    return (
      <>
        {/* `.editor-toolbar` supplies the document toolbar skin and its .tb-btn
            paint; the draft only overrides its fixed single row so this bar can
            wrap. The rewrite control keeps its text, so it gets the one
            draft-only width override. */}
        <div className="ai-writing-toolbar editor-toolbar" role="toolbar" aria-label="编辑工具栏">
          {DRAFT_COMMAND_IDS.map((id) => (
            <EditorCommandButton key={id} id={id} editor={editor} locked={locked} />
          ))}
          {rewriteSettings && (
            <button
              type="button"
              className="tb-btn ai-writing-toolbar-rewrite"
              aria-label="AI 改写"
              title="选中同一段内的文字即可改写"
              disabled={!canCaptureRewrite}
              // The rewrite target is captured on click from the live selection,
              // so the press must not move focus into the toolbar first.
              onPointerDown={(event) => event.preventDefault()}
              onMouseDown={(event) => event.preventDefault()}
              onClick={openRewrite}
            >
              <ArtIcon name="document-assistant" fallback={<PenLine size={15} />} />
              <span>AI 改写</span>
            </button>
          )}
        </div>
        {rewriteSettings && rewriteTarget && (
          <AiWritingRewrite
            source={rewriteTarget.text}
            settings={rewriteSettings}
            onClose={closeRewrite}
            onApply={(text: string) => {
              if (!editor || editor.isDestroyed || locked) return false;
              const tr = replaceWritingSelection(editor.state, rewriteTarget, text);
              if (!tr) return false;
              onBeforeRewrite?.();
              if (!dispatchIsolatedEdit(editor, tr)) return false;
              setRewriteTarget(null);
              focusEditor();
              return true;
            }}
          />
        )}
        <div className="ai-writing-paper">
          <EditorContent editor={editor} />
        </div>
      </>
    );
  },
);

export default AiWritingBody;
