// ownerPrompt.ts -- asks the terminal for the owner's username and password and returns their signer
// (signedTreeWrite.ts). The password is read hidden, used once to derive the key, and not kept.
import inquirer from 'inquirer';
import { ownerSigner, type TreeSigner } from './signedTreeWrite.js';

export async function promptOwnerSigner(namespace: string, username?: string): Promise<TreeSigner> {
  if (!process.stdin.isTTY) throw new Error('Signing needs an interactive terminal (the password is never taken from flags or the environment).');
  const answers = await inquirer.prompt([
    ...(username ? [] : [{ type: 'input', name: 'username', message: `Owner of ${namespace} -- username:` }]),
    { type: 'password', name: 'password', mask: '*', message: 'Password:' },
  ] as any);
  return ownerSigner(String(username ?? answers.username ?? '').trim(), String(answers.password ?? ''), namespace);
}
