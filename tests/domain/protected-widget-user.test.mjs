import test from 'node:test';
import assert from 'node:assert/strict';
import {protectedUser} from '../../modules/domain/access/access-management.mjs';

function fixture(user,roles=[]){
 return {query:async sql=>({rows:sql.includes('FROM users')?(user?[user]:[]):roles.map(handle=>({handle}))})};
}

test('widget machine cannot be assigned human roles even after its membership is removed',async()=>{
 assert.equal(await protectedUser(fixture({kind:'bot',handle:'epilaniya-widget-demo'}),'42'),true);
 assert.equal(await protectedUser(fixture({kind:'bot',handle:'renamed-machine'},['epilaniya-widget-demo']),'42'),true);
});

test('gift-wheel machines remain protected by identity and membership',async()=>{
 assert.equal(await protectedUser(fixture({kind:'bot',handle:'epilaniya-gift-wheel-site'}),'42'),true);
 assert.equal(await protectedUser(fixture({kind:'bot',handle:'renamed-gift-machine'},['epilaniya-gift-wheel-site']),'42'),true);
});

test('human assignments and existing protected identities keep their boundary',async()=>{
 assert.equal(await protectedUser(fixture({kind:'normal',handle:'operator'},['epilaniya-administrator']),'42'),false);
 assert.equal(await protectedUser(fixture({kind:'system',handle:'system'}),'42'),true);
 assert.equal(await protectedUser(fixture(null),'42'),true);
 assert.equal(await protectedUser(fixture({kind:'bot',handle:'access-machine'},['epilaniya-access-manager']),'42'),true);
});
