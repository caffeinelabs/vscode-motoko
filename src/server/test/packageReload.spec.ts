import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Connection, Diagnostic } from 'vscode-languageserver/node';
import { URI } from 'vscode-uri';
import { defaultAfterAll, makeTextDocument, wait } from './helpers';
import { clientInitParams, setupClientServer } from './mock';

jest.setTimeout(60000);

/**
 * A project whose packtool takes 6 s and resolves package `pkg` to the
 * directory named in `packages.txt`. `main.mo` uses `A.g`, which only exists
 * in version 2 of the package.
 */
function writeFixture(dir: string) {
    const write = (path: string, text: string) => {
        mkdirSync(join(dir, path, '..'), { recursive: true });
        writeFileSync(join(dir, path), text);
    };
    write(
        'dfx.json',
        JSON.stringify({
            canisters: {},
            defaults: {
                build: { packtool: 'cat packages.txt && sleep 6' },
            },
        }),
    );
    write('packages.txt', '--package pkg lib/pkg-1');
    write('lib/pkg-1/A.mo', 'module {\n    public func f() : Nat { 1 };\n};\n');
    write(
        'lib/pkg-2/A.mo',
        'module {\n    public func f() : Nat { 1 };\n    public func g() : Nat { 2 };\n};\n',
    );
    write(
        'src/main.mo',
        'import A "mo:pkg/A";\n\nmodule {\n    public func run() : Nat {\n        A.g();\n    };\n};\n',
    );
}

describe('package reload', () => {
    let dir: string;
    let client: Connection;
    let server: Connection;

    beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), 'motoko-package-reload-'));
        writeFixture(dir);
    });

    afterEach(async () => {
        try {
            await defaultAfterAll(client, server);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    test('A load superseded by a package config change does not end the reload', async () => {
        const rootUri = URI.file(dir);
        const main = makeTextDocument(rootUri, 'src/main.mo');
        [client, server] = setupClientServer(true);

        const published: { at: number; diagnostics: Diagnostic[] }[] = [];
        let onPublished = () => {};
        client.onNotification(
            'textDocument/publishDiagnostics',
            (params: { uri: string; diagnostics: Diagnostic[] }) => {
                if (params.uri === main.uri) {
                    published.push({
                        at: Date.now(),
                        diagnostics: params.diagnostics,
                    });
                    onPublished();
                }
            },
        );
        const loadsFinishedAt: number[] = [];
        client.onNotification('custom/initialized', () => {
            loadsFinishedAt.push(Date.now());
        });

        await client.sendRequest(
            'initialize',
            clientInitParams(rootUri, { useDefaultMocJs: true }),
        );
        await client.sendNotification('initialized', {});
        await client.sendNotification('textDocument/didOpen', {
            textDocument: main,
        });

        // The first load starts 1 s after `initialized` and takes 6 s. While
        // it runs, the package is upgraded (like `mops install` after an edit
        // of `mops.toml`).
        await wait(4);
        writeFileSync(join(dir, 'packages.txt'), '--package pkg lib/pkg-2');
        await client.sendNotification('workspace/didChangeWatchedFiles', {
            changes: [
                {
                    uri: URI.file(join(dir, 'dfx.json')).toString(),
                    type: 2, // Changed
                },
            ],
        });

        // Wait for diagnostics without errors (at most 30 s), then for any
        // late ones
        await new Promise<void>((resolve) => {
            const timeout = setTimeout(resolve, 30000);
            onPublished = () => {
                if (!published[published.length - 1].diagnostics.length) {
                    clearTimeout(timeout);
                    resolve();
                }
            };
        });
        await wait(3);

        // `main.mo` is only checked once the packages of the change are loaded
        expect(published.length).toBeGreaterThan(0);
        expect(
            published.flatMap(({ diagnostics }) =>
                diagnostics.map(({ message }) => message),
            ),
        ).toStrictEqual([]);
        expect(loadsFinishedAt).toHaveLength(1);
        expect(
            published.filter(({ at }) => at < loadsFinishedAt[0]),
        ).toStrictEqual([]);
    });
});
