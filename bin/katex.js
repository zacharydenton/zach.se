#!/usr/bin/env node
'use strict';

// Zero-dependency server-side KaTeX renderer for Pandoc HTML math spans.
// Uses the vendored static/katex/katex.min.js so rendered markup always matches katex.min.css.
var fs = require('fs');
var path = require('path');
var katex = require(path.join(__dirname, '..', 'static', 'katex', 'katex.min.js'));

var MATH_SPAN_RE = /<span\s+class="math\s+(inline|display)">([\s\S]*?)<\/span>/g;

function decodeEntities(str) {
  return str
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;/g, "'")
    .replace(/&amp;/g, '&');
}

function stripLegacyDelimiters(tex) {
  if (
    (tex.startsWith('\\(') && tex.endsWith('\\)')) ||
    (tex.startsWith('\\[') && tex.endsWith('\\]'))
  ) {
    return tex.slice(2, -2);
  }
  return tex;
}

function render(html, label) {
  if (html.indexOf('class="math') === -1) return html;
  return html.replace(MATH_SPAN_RE, function (full, mode, inner) {
    // Skip spans that already contain rendered KaTeX markup
    if (inner.indexOf('<span') !== -1) return full;
    var tex = stripLegacyDelimiters(decodeEntities(inner));
    var displayMode = mode === 'display';
    try {
      var rendered = katex.renderToString(tex, { displayMode: displayMode, throwOnError: true });
      return '<span class="math ' + mode + '">' + rendered + '</span>';
    } catch (err) {
      process.stderr.write('[katex] ' + (label || 'stdin') + ': ' + err.message + '\n');
      return '<span class="math ' + mode + '">' + katex.renderToString(tex, { displayMode: displayMode, throwOnError: false }) + '</span>';
    }
  });
}

if (process.argv.length > 2) {
  process.argv.slice(2).forEach(function (filePath) {
    var html = fs.readFileSync(filePath, 'utf8');
    var processed = render(html, filePath);
    if (processed !== html) fs.writeFileSync(filePath, processed, 'utf8');
  });
} else {
  var chunks = [];
  process.stdin.on('data', function (chunk) {
    chunks.push(chunk);
  });
  process.stdin.on('end', function () {
    process.stdout.write(render(Buffer.concat(chunks).toString('utf8'), 'stdin'));
  });
}
