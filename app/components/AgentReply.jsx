import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

const markdownPlugins = [remarkGfm];
const cellAlignments = new Set(['left', 'center', 'right']);

// react-markdown turns GFM column alignment into inline styles, which the page's CSP blocks
// in server-rendered HTML. Use a class instead so alignment survives a reload.
function TableCell({ node, style, className, as: Cell, ...props }) {
  const align = cellAlignments.has(style?.textAlign) ? `align-${style.textAlign}` : undefined;
  return <Cell {...props} className={[className, align].filter(Boolean).join(' ') || undefined} />;
}

const markdownComponents = {
  th: props => <TableCell {...props} as="th" />,
  td: props => <TableCell {...props} as="td" />,
  a: ({ node, href, children, ...props }) => href
    ? <a {...props} href={href} target="_blank" rel="noopener noreferrer">{children}</a>
    : <span>{children}</span>,
  table: ({ node, ...props }) => (
    <div className="reply-table" role="region" aria-label="Response table" tabIndex={0}><table {...props} /></div>
  ),
};

function replyLink(url) {
  return /^(?:https?:\/\/|mailto:)/i.test(url) ? url : '';
}

export function AgentReply({ text }) {
  return (
    <div className="reply-markdown">
      <Markdown remarkPlugins={markdownPlugins} components={markdownComponents} skipHtml
        disallowedElements={['img']} urlTransform={replyLink}>{text}</Markdown>
    </div>
  );
}
