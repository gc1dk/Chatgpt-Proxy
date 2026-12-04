'use strict';

// Model catalog. GPT-6 only — the driven site reports what it actually serves.
// Original abstract glyph, not an official provider logo.

const GPT6_SVG =
  '<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="GPT-6">' +
  '<defs>' +
  '<linearGradient id="gpt6a" x1="0" y1="0" x2="1" y2="1">' +
  '<stop offset="0%" stop-color="#a78bfa"/><stop offset="55%" stop-color="#22d3ee"/><stop offset="100%" stop-color="#10a37f"/>' +
  '</linearGradient>' +
  '<linearGradient id="gpt6b" x1="0" y1="1" x2="1" y2="0">' +
  '<stop offset="0%" stop-color="#22d3ee"/><stop offset="100%" stop-color="#a78bfa"/>' +
  '</linearGradient>' +
  '</defs>' +
  '<path fill="url(#gpt6a)" d="M12 1.6l3.1 5.3 6.1 1.1-4.3 4.4 1 6.1-5.4-2.7-5.4 2.7 1-6.1L3.7 8l6.1-1.1L12 1.6z" opacity=".95"/>' +
  '<circle cx="12" cy="11.6" r="3.4" fill="#0a0e14"/>' +
  '<path fill="url(#gpt6b)" d="M12 8.8a2.8 2.8 0 1 1 0 5.6 2.8 2.8 0 0 1 0-5.6zm0 1.2a1.6 1.6 0 1 0 0 3.2 1.6 1.6 0 0 0 0-3.2z"/>' +
  '<circle cx="19.4" cy="4.4" r="1.7" fill="url(#gpt6b)"/>' +
  '</svg>';

const MODELS = [
  {
    id: 'gpt-6',
    name: 'GPT-6',
    provider: 'Driven site',
    tagline: 'The current model served by the live engine',
    context: 'rolling · auto-compact',
    features: ['reasoning', 'general', 'vision', 'tools', 'streaming', 'json'],
    colors: ['#a78bfa', '#22d3ee', '#10a37f'],
    capabilities: {
      tools: true,
      tool_calls: true,
      parallel_tool_calls: true,
      streaming: true,
      vision: true,
      json_mode: true,
    },
    svg: GPT6_SVG,
  },
];

function findModel(id) {
  return MODELS.find((m) => m.id === id) || MODELS[0];
}

module.exports = { MODELS, findModel };
