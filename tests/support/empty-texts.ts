// Finds every place on the website that can say "nothing" or draw how many there are, by its words and by how it is built.
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

const CLIENT = path.resolve(__dirname, '../../src/client/src');
const SAYS_NOTHING = /^(No|Nothing|None|There (is|are) (no|none))\b.*\s|\s(yet|nothing|none)\b/;
const IS_AMOUNT = /^(length|size|total|active|used|needed|online|detected|paired|appCount|weeklyCreated|sourcesImported|\w+Count)$/;

const oneLine = (node: ts.Node) => node.getText().replace(/\s+/g, ' ');

/** `length === 0`, `!length`, or anything that is drawn only when there is none. */
function isAskedForNone(node: ts.Node): boolean {
  let at = node;
  while (ts.isParenthesizedExpression(at.parent) || ts.isNonNullExpression(at.parent)) at = at.parent;
  const { parent } = at;
  if (ts.isPrefixUnaryExpression(parent)) return parent.operator === ts.SyntaxKind.ExclamationToken;
  if (ts.isConditionalExpression(parent)) return parent.condition === at;
  if (!ts.isBinaryExpression(parent)) return false;
  const operator = parent.operatorToken.getText();
  if (/^(===|==|<)$/.test(operator) && /^[01]$/.test(parent.right.getText())) return true;
  return /^(>|>=|!==)$/.test(operator) && /^[01]$/.test(parent.right.getText()) && ts.isConditionalExpression(parent.parent) && parent.parent.condition === parent;
}

/** It ends up as a number that somebody reads. */
function isDrawn(node: ts.Node): boolean {
  for (let at = node; at.parent; at = at.parent) {
    const { parent } = at;
    if (ts.isTemplateSpan(parent)) return true;
    if (ts.isJsxExpression(parent)) return !ts.isJsxAttribute(parent.parent) || /^(value|label|title|used)$/.test(parent.parent.name.getText());
    const goesOn = ts.isParenthesizedExpression(parent) || (ts.isConditionalExpression(parent) && parent.condition !== at)
      || (ts.isBinaryExpression(parent) && /^(\+|-|\?\?|&&)$/.test(parent.operatorToken.getText()) && (parent.operatorToken.getText() !== '&&' || parent.right === at));
    if (!goesOn) return false;
  }
  return false;
}

/** Each one is `file: what`. */
export function findEmptyTexts(source: string, file: string): string[] {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const found: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && node.expression.getText() === 'countText') {
      const label = ts.isObjectLiteralExpression(node.parent.parent)
        ? node.parent.parent.properties.find((entry) => entry.name?.getText() === 'label') as ts.PropertyAssignment | undefined : undefined;
      found.push(`number ${label ? (label.initializer as ts.StringLiteral).text : oneLine(node)}`);
      return;
    }
    if (ts.isPropertyAccessExpression(node) && IS_AMOUNT.test(node.name.text)) {
      // A file without screens draws nothing itself. What it says is found by its words.
      if (isAskedForNone(node)) { if (file.endsWith('x')) found.push(`none of ${oneLine(node.expression)}`); }
      else if (isDrawn(node)) found.push(`how many ${oneLine(node)}`);
    }
    if (ts.isBinaryExpression(node) && /^(\?\?|\|\|)$/.test(node.operatorToken.getText()) && node.right.getText() === '0') found.push(`0 instead of ${oneLine(node.left)}`);
    const words = ts.isJsxText(node) || ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateHead(node) ? node.text.replace(/\s+/g, ' ').trim() : '';
    const isClass = ts.isJsxAttribute(node.parent ?? node) && (node.parent as ts.JsxAttribute).name.getText() === 'className';
    if (!isClass && SAYS_NOTHING.test(`${words} `)) found.push(words);
    node.forEachChild(visit);
  };
  visit(tree);
  return [...new Set(found)].map((what) => `${file}: ${what}`);
}

export const findAllEmptyTexts = (): string[] => fs.readdirSync(CLIENT, { recursive: true, encoding: 'utf8' })
  .filter((file) => /\.tsx?$/.test(file)).sort()
  .flatMap((file) => findEmptyTexts(fs.readFileSync(path.join(CLIENT, file), 'utf8'), file.replaceAll(path.sep, '/')));
