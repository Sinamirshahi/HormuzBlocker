import { describe, expect, it } from 'vitest';
import { pickRegional, primaryLanguages } from '../../src/sw/firstRun.ts';

describe('first run (DESIGN.md section 20)', () => {
  it('takes primary subtags, once each', () => {
    expect(primaryLanguages(['de-AT', 'de', 'en-US', 'pt_BR', '', 'x'])).toEqual(['de', 'en', 'pt']);
  });
  it('picks regional rulesets for the languages, never for English', () => {
    const index = {
      rulesets: [
        { id: 'core', title: '', defaultEnabled: true, rules: 1, regexRules: 0 },
        { id: 'region-deu', title: '', defaultEnabled: false, rules: 1, regexRules: 0, group: 'regions', languages: ['de', 'lb'] },
        { id: 'region-eng', title: '', defaultEnabled: false, rules: 1, regexRules: 0, group: 'regions', languages: ['en'] },
        { id: 'region-fra', title: '', defaultEnabled: false, rules: 1, regexRules: 0, group: 'regions', languages: ['fr'] },
      ],
    };
    expect(pickRegional(index, ['en', 'de'])).toEqual([{ id: 'region-deu', language: 'de' }]);
    expect(pickRegional(index, ['en'])).toEqual([]);
  });
});
