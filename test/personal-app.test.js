'use strict';
const test=require('node:test');const assert=require('node:assert');const fs=require('node:fs');const path=require('node:path');
test('personal app is not served from Render',()=>{const s=fs.readFileSync(path.join(__dirname,'..','server.js'),'utf8');assert.ok(!s.includes('handlePersonalApp'));assert.ok(!s.includes("require('./personal-app')"));});
