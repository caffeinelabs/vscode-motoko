/* eslint-disable jest/expect-expect */
import { URI } from 'vscode-uri';
import { join } from 'node:path';
import { cwd } from 'node:process';
import {
    TextDocument,
    defaultBeforeAll,
    defaultAfterAll,
    openTextDocuments,
    runTest,
} from './helpers';
import { TEST_GET_LOADED_TYPED_FILES } from '../../common/connectionTypes';
import { Connection, Location, Position, Range } from 'vscode-languageserver';
import { compareLocations } from '../utils';
import * as navigation from '../navigation';

type LocationWithMetadata = {
    location: Location;
    isDefinition: boolean;
};

type RangeWithMetadata = {
    range: Range;
    isDefinition: boolean;
};

jest.setTimeout(180000);

const rootUri = URI.parse(join(cwd(), 'test', 'definition'));

async function testReferencesImpl(
    client: Connection,
    textDocuments: Map<string, TextDocument>,
    expected: LocationWithMetadata[],
): Promise<void> {
    // Open all files that we plan to test. This is to avoid opening and
    // reading documents multiple times.
    await openTextDocuments(
        client,
        textDocuments,
        rootUri,
        expected.map((l) => l.location.uri),
    );
    // Test that finding all references from every expected reference will
    // be equal.
    await Promise.all(
        expected.map(async (loc) => {
            const textDocument = textDocuments.get(loc.location.uri);
            for (const includeDeclaration of [false, true]) {
                const locations = await client.sendRequest<Location[]>(
                    'textDocument/references',
                    {
                        textDocument,
                        position: loc.location.range.start,
                        context: { includeDeclaration },
                    },
                );
                const expected2 = includeDeclaration
                    ? expected
                    : expected.filter((l) => !l.isDefinition);
                expect(locations.sort(compareLocations)).toStrictEqual(
                    expected2.map((l) => l.location).sort(compareLocations),
                );
            }
        }),
    );
}

describe('references', () => {
    let client: Connection;
    let server: Connection;

    function location(
        path: string,
        line: number,
        startCharacter: number,
        endCharacter: number,
        isDefinition: boolean,
    ): LocationWithMetadata {
        const location = Location.create(
            URI.parse(join(rootUri.fsPath, path)).toString(),
            Range.create(
                Position.create(line, startCharacter),
                Position.create(line, endCharacter),
            ),
        );
        return { location, isDefinition };
    }

    const textDocuments = new Map<string, TextDocument>();

    async function testReferences(
        expected: LocationWithMetadata[],
    ): Promise<void> {
        return testReferencesImpl(client, textDocuments, expected);
    }

    beforeAll(async () => {
        [client, server] = await defaultBeforeAll(rootUri, true, {
            useDefaultMocJs: true,
        });
    });

    afterAll(async () => {
        await defaultAfterAll(client, server);
    });

    test('Can find all references from definition', () =>
        testReferences([
            location('B.mo', 3, 25, 30, false), // C.other
            location('C.mo', 2, 15, 20, true), // definition of other
        ]));

    test('Can find all references in nested path', () =>
        testReferences([
            location('A.mo', 6, 30, 35, false), // C.Inner.inner
            location('B.mo', 10, 31, 36, false), // C.Inner.inner
            location('C.mo', 8, 19, 24, true), // definition of inner
        ]));

    test('Can find all references of nested path', () =>
        testReferences([
            location('A.mo', 6, 24, 29, false), // C.Inner
            location('B.mo', 10, 25, 30, false), // C.Inner
            location('C.mo', 7, 18, 23, true), // definition of Inner (lab)
        ]));

    test('Can find all function references', () =>
        testReferences([
            location('B.mo', 5, 17, 20, false), // C.inc
            location('C.mo', 3, 16, 19, true), // definition of inc (lab)
        ]));

    test('Can find all object method references', () =>
        testReferences([
            location('A.mo', 6, 17, 21, false), // a.meth
            location('B.mo', 9, 20, 24, true), // definition of meth
        ]));

    test('Can find all references of local variable', () =>
        testReferences([
            location('A.mo', 6, 15, 16, false), // a in a.meth(...)
            location('A.mo', 5, 12, 13, true), // definition of a
        ]));

    test('Can find all references of circular chain', () => {
        const refs = [12, 14, 16, 18, 20, 22].map(
            (column) => location('circular.mo', 5, column, column + 1, false), // /\.o\.?/
        );
        return testReferences([
            ...refs,
            location('circular.mo', 2, 19, 20, true), // definition of o
        ]);
    }, 20000);

    test('Can find all references of method (subtype and supertype)', () =>
        testReferences([
            location('sub.mo', 15, 6, 10, false), // c.meth
            location('sub.mo', 2, 16, 20, true), // definition of Class1.meth
            location('sub.mo', 8, 16, 20, true), // definition of Class2.meth
        ]));

    test('Can find all references of type', () =>
        testReferences([
            location('record.mo', 1, 9, 12, true), // definition of Foo
            location('record.mo', 4, 18, 21, false), // Foo in annotation
        ]));

    test('Can find all references of record (type definition)', () =>
        testReferences([
            location('record.mo', 1, 17, 20, true), // type definition of bar (type Foo)
            location('record.mo', 4, 26, 29, true), // expression definition of bar (field assignment)
            location('record.mo', 5, 12, 15, false), // bar in foo.bar (test1)
        ]));

    test('Can find all references of record (annotation expression)', () =>
        testReferences([
            location('record.mo', 9, 20, 23, true), // type definition of bar (expression type annotation)
            location('record.mo', 9, 36, 39, true), // expression definition of bar (field assignment)
            location('record.mo', 10, 12, 15, false), // bar in foo.bar (test2)
        ]));

    test('Can find all references of record (switch/case)', () =>
        testReferences([
            location('record.mo', 14, 18, 21, true), // expression definition of bar (field assignment)
            location('record.mo', 15, 26, 29, true), // type definition of bar (pattern type annotation)
            location('record.mo', 15, 43, 46, false), // bar in foo.bar (test3)
        ]));

    test('Can find all references of an import alias', () =>
        testReferences([
            location('B.mo', 0, 7, 8, true), // import C "C"
            location('B.mo', 3, 23, 24, false), // C.other
            location('B.mo', 5, 15, 16, false), // C.inc
            location('B.mo', 5, 21, 22, false), // C.value
            location('B.mo', 10, 23, 24, false), // C.Inner.inner
        ]));

    test('Does not resolve every node for an import alias', async () => {
        // `C` in `C.other`: its definition is the module `C.mo`, which has no
        // name
        const { location: alias } = location('B.mo', 3, 23, 24, false);
        await openTextDocuments(client, textDocuments, rootUri, [alias.uri]);
        const findDefinitions = jest.spyOn(navigation, 'findDefinitions');
        try {
            await client.sendRequest<Location[]>('textDocument/references', {
                textDocument: textDocuments.get(alias.uri),
                position: alias.range.start,
                context: { includeDeclaration: true },
            });
            // For the position of the request, and for the alias and its ID
            // at its binding and each of its 4 uses
            expect(findDefinitions).toHaveBeenCalledTimes(11);
        } finally {
            findDefinitions.mockRestore();
        }
    });
});

// Note: this test suite opens and closes each document individually without
// caching them and runs considerably slower than the 'references' test. You
// probably want to use that test suite instead.
describe('local references', () => {
    function range(
        line: number,
        startCharacter: number,
        endCharacter: number,
        isDefinition: boolean,
    ): RangeWithMetadata {
        const range = Range.create(
            Position.create(line, startCharacter),
            Position.create(line, endCharacter),
        );
        return { range, isDefinition };
    }

    async function testReferences(
        path: string,
        expected: RangeWithMetadata[],
    ): Promise<void> {
        const uri = URI.parse(join(rootUri.fsPath, path)).toString();
        const loadedTypedFiles = await runTest(
            rootUri,
            async (client) => {
                const textDocuments = new Map<string, TextDocument>();
                await testReferencesImpl(
                    client,
                    textDocuments,
                    expected.map((range) => ({
                        location: Location.create(uri, range.range),
                        isDefinition: range.isDefinition,
                    })),
                );
                return await client.sendRequest(TEST_GET_LOADED_TYPED_FILES, {
                    uri,
                });
            },
            true,
            { useDefaultMocJs: true },
        );

        expect(loadedTypedFiles).toStrictEqual([uri]);
    }

    test('Only one AST is loaded for local reference', () =>
        testReferences('A.mo', [
            range(6, 15, 16, false), // a in a.meth(...)
            range(5, 12, 13, true), // definition of a
        ]));
});
