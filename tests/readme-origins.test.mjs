import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = file => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');

test('the README names every external origin the policy allows, and no others', () => {
    const note = read('README.md').split('\n').find(line => line.startsWith('- The Content Security Policy'));
    const origins = text => [...text.matchAll(/https?:\/\/[^\s;`]+/g)].map(([url]) => url).sort();
    const policies = [read('index.html').match(/http-equiv="Content-Security-Policy" content="([^"]+)"/)[1],
        read('_headers').match(/Content-Security-Policy: (.+)/)[1]];
    for (const policy of policies) assert.deepEqual(origins(note), origins(policy));
});
