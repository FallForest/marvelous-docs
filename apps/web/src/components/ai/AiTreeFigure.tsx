import type { AiVisual, AiVisualTreeNode } from '../../lib/ai/types';
import '../../styles/ai-visual-tree.css';
type TreeVisual = Extract<AiVisual, { type: 'tree' }>;
function TreeNode({ node }: { node: AiVisualTreeNode }) {
  const hasChildren = !!node.children && node.children.length > 0;
  if (!hasChildren) {
    return (
      <li className="ai-tree-node">
        <div className="ai-tree-leaf">
          <span className="ai-tree-label">{node.label}</span>
          {node.note ? <p className="ai-tree-note">{node.note}</p> : null}
        </div>
      </li>
    );
  }
  return (
    <li className="ai-tree-node">
      <details className="ai-tree-disclosure">
        <summary className="ai-tree-label">{node.label}</summary>
        {node.note ? <p className="ai-tree-note">{node.note}</p> : null}
        <ul className="ai-tree-children">
          {node.children!.map((child, index) => (
            <TreeNode key={index} node={child} />
          ))}
        </ul>
      </details>
    </li>
  );
}
export default function AiTreeFigure({ visual }: { visual: TreeVisual }) {
  const { root } = visual;
  const hasChildren = !!root.children && root.children.length > 0;
  // The title is the accessible name; when it repeats the root label the
  // visible caption would say the same thing twice.
  const showCaption = visual.title !== root.label;
  return (
    <figure
      className="ai-visual ai-visual-tree"
      aria-label={showCaption ? undefined : visual.title}
    >
      {showCaption ? <figcaption>{visual.title}</figcaption> : null}
      <div className="ai-tree-root">
        <span className="ai-tree-label">{root.label}</span>
        {root.note ? <p className="ai-tree-note">{root.note}</p> : null}
      </div>
      {hasChildren ? (
        <ul className="ai-tree-branches">
          {root.children!.map((child, index) => (
            <TreeNode key={index} node={child} />
          ))}
        </ul>
      ) : null}
    </figure>
  );
}