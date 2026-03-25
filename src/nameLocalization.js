const DEVANAGARI_REGEX = /[\u0900-\u097F]/;

const VOWELS = [
  ['aa', { independent: 'आ', matra: 'ा' }],
  ['ai', { independent: 'ऐ', matra: 'ै' }],
  ['au', { independent: 'औ', matra: 'ौ' }],
  ['ee', { independent: 'ई', matra: 'ी' }],
  ['ii', { independent: 'ई', matra: 'ी' }],
  ['oo', { independent: 'ऊ', matra: 'ू' }],
  ['uu', { independent: 'ऊ', matra: 'ू' }],
  ['ri', { independent: 'ऋ', matra: 'ृ' }],
  ['a', { independent: 'अ', matra: '' }],
  ['i', { independent: 'इ', matra: 'ि' }],
  ['u', { independent: 'उ', matra: 'ु' }],
  ['e', { independent: 'ए', matra: 'े' }],
  ['o', { independent: 'ओ', matra: 'ो' }]
];

const CONSONANTS = [
  ['chh', 'छ'],
  ['tth', 'ठ'],
  ['ddh', 'ढ'],
  ['kh', 'ख'],
  ['gh', 'घ'],
  ['ch', 'च'],
  ['jh', 'झ'],
  ['th', 'थ'],
  ['dh', 'ध'],
  ['ph', 'फ'],
  ['bh', 'भ'],
  ['sh', 'श'],
  ['gn', 'ज्ञ'],
  ['tr', 'त्र'],
  ['gy', 'ज्ञ'],
  ['k', 'क'],
  ['g', 'ग'],
  ['c', 'क'],
  ['j', 'ज'],
  ['t', 'ट'],
  ['d', 'ड'],
  ['n', 'न'],
  ['p', 'प'],
  ['b', 'ब'],
  ['m', 'म'],
  ['y', 'य'],
  ['r', 'र'],
  ['l', 'ल'],
  ['v', 'व'],
  ['w', 'व'],
  ['s', 'स'],
  ['h', 'ह'],
  ['f', 'फ'],
  ['z', 'ज़'],
  ['q', 'क'],
  ['x', 'क्स']
];

function matchPattern(input, start, patterns) {
  for (let i = 0; i < patterns.length; i += 1) {
    const [key, value] = patterns[i];
    if (input.startsWith(key, start)) {
      return { key, value };
    }
  }
  return null;
}

function isVowelAhead(input, index) {
  return Boolean(matchPattern(input, index, VOWELS));
}

function romanWordToHindi(word) {
  const lower = word.toLowerCase();
  let output = '';
  let i = 0;

  while (i < lower.length) {
    const consonant = matchPattern(lower, i, CONSONANTS);
    if (consonant) {
      i += consonant.key.length;
      const vowel = matchPattern(lower, i, VOWELS);
      if (vowel) {
        output += consonant.value + vowel.value.matra;
        i += vowel.key.length;
      } else if (i < lower.length && /[a-z]/.test(lower[i]) && !isVowelAhead(lower, i)) {
        output += consonant.value + '्';
      } else {
        output += consonant.value;
      }
      continue;
    }

    const vowel = matchPattern(lower, i, VOWELS);
    if (vowel) {
      output += vowel.value.independent;
      i += vowel.key.length;
      continue;
    }

    output += word[i];
    i += 1;
  }

  return output
    .replace(/न्([जझञ])/g, 'ं$1')
    .replace(/न्([कखगघ])/g, 'ं$1')
    .replace(/न्([टठडढ])/g, 'ं$1')
    .replace(/न्([तथदध])/g, 'ं$1')
    .replace(/न्([पफबभ])/g, 'ं$1');
}

export function getLocalizedName(name, language) {
  const raw = String(name || '').trim();
  if (!raw || language !== 'hi' || DEVANAGARI_REGEX.test(raw)) {
    return raw;
  }

  return raw
    .split(/(\s+|-|')/)
    .map((part) => (/^[A-Za-z]+$/.test(part) ? romanWordToHindi(part) : part))
    .join('');
}
