import { toJsonSchema } from '@valibot/to-json-schema';
import * as v from 'valibot';
import { describe, expect, test } from 'vitest';
import type { JsonObject, JsonValue } from '../json.ts';
import { replyBlocksSchema } from './slack-blocks.ts';

function issues(blocks: JsonValue): string[] {
	const result = v.safeParse(replyBlocksSchema, blocks);

	return result.success ? [] : result.issues.map((issue) => issue.message);
}

function barChart(series: JsonValue, categories: string[]) {
	return {
		type: 'data_visualization',
		title: 'Builds',
		chart: { type: 'bar', series, axis_config: { categories } },
	};
}

function table(rows: JsonValue[][], extra: JsonObject = {}) {
	return { type: 'data_table', caption: 'Results', rows, ...extra };
}

const text = (value: string) => ({ type: 'raw_text', text: value });

describe('replyBlocksSchema', () => {
	test('accepts the display-only capability set', () => {
		const blocks: JsonValue = [
			{ type: 'header', text: { type: 'plain_text', text: 'Weekly build health' } },
			{ type: 'markdown', text: 'Failures dropped after [#42](https://github.com/o/r/pull/42).' },
			{ type: 'divider' },
			{
				type: 'section',
				text: { type: 'mrkdwn', text: '*Summary*' },
				fields: [{ type: 'plain_text', text: 'Passed: 40' }],
			},
			{ type: 'context', elements: [{ type: 'mrkdwn', text: 'Source: CI API' }] },
			{
				type: 'data_visualization',
				title: 'Outcome split',
				chart: {
					type: 'pie',
					segments: [
						{ label: 'Passed', value: 40 },
						{ label: 'Failed', value: 2 },
					],
				},
			},
			barChart(
				[
					{
						name: 'Failures',
						data: [
							{ label: 'Mon', value: 1 },
							{ label: 'Tue', value: 1 },
						],
					},
				],
				['Mon', 'Tue'],
			),
			table(
				[
					[text('Job'), text('Minutes')],
					[text('lint'), { type: 'raw_number', value: 1.5 }],
				],
				{ page_size: 10, row_header_column_index: 0 },
			),
		];

		expect(issues(blocks)).toEqual([]);
	});

	test.each([
		['image block', { type: 'image', image_url: 'https://example.com/a.png', alt_text: 'a' }],
		['actions block', { type: 'actions', elements: [{ type: 'button', action_id: 'go' }] }],
		[
			'section accessory',
			{
				type: 'section',
				text: { type: 'mrkdwn', text: 'hi' },
				accessory: { type: 'image', image_url: 'https://example.com/a.png', alt_text: 'a' },
			},
		],
		[
			'context image element',
			{
				type: 'context',
				elements: [{ type: 'image', image_url: 'https://example.com/a.png', alt_text: 'a' }],
			},
		],
		['rich_text table cell', table([[text('A')], [{ type: 'rich_text', elements: [] }]])],
	])('rejects %s', (_name, block) => {
		expect(issues([block])).not.toEqual([]);
	});

	test('rejects a section with neither text nor fields', () => {
		expect(issues([{ type: 'section' }])).toContain('section needs text or fields');
	});

	test('rejects series data that does not cover every category exactly once', () => {
		expect(
			issues([barChart([{ name: 'A', data: [{ label: 'Mon', value: 1 }] }], ['Mon', 'Tue'])]),
		).toContain('series[0].data is missing categories: "Tue"');
		expect(
			issues([barChart([{ name: 'A', data: [{ label: 'Wed', value: 1 }] }], ['Mon'])]),
		).toContain(
			'series[0].data label "Wed" is not in axis_config.categories; change the label or add "Wed" to axis_config.categories',
		);
	});

	test('rejects duplicate axis categories', () => {
		expect(
			issues([barChart([{ name: 'A', data: [{ label: 'Mon', value: 1 }] }], ['Mon', 'Mon'])]),
		).toContain('axis_config.categories lists "Mon" more than once; remove the duplicate');
	});

	test('rejects duplicate series names', () => {
		const series = { name: 'A', data: [{ label: 'Mon', value: 1 }] };

		expect(issues([barChart([series, series], ['Mon'])])).toContain(
			'series[1].name "A" is not unique',
		);
	});

	test('rejects non-finite chart and table numbers', () => {
		expect(
			issues([
				{
					type: 'data_visualization',
					title: 'Split',
					chart: {
						type: 'pie',
						segments: [{ label: 'Overflow', value: Number.POSITIVE_INFINITY }],
					},
				},
			]),
		).toEqual([expect.stringMatching(/finite/i)]);
		expect(
			issues([
				barChart(
					[{ name: 'A', data: [{ label: 'Mon', value: Number.POSITIVE_INFINITY }] }],
					['Mon'],
				),
			]),
		).toEqual([expect.stringMatching(/finite/i)]);
		expect(
			issues([table([[text('N')], [{ type: 'raw_number', value: Number.NEGATIVE_INFINITY }]])]),
		).toEqual([expect.stringMatching(/finite/i)]);
		expect(issues([table([[text('N')], [Number.POSITIVE_INFINITY]])])).toEqual([
			expect.stringMatching(/received Infinity/),
		]);
	});

	test('rejects non-positive pie segments', () => {
		expect(
			issues([
				{
					type: 'data_visualization',
					title: 'Split',
					chart: { type: 'pie', segments: [{ label: 'None', value: 0 }] },
				},
			]),
		).toEqual([expect.stringMatching(/>0/)]);
	});

	test('rejects more than two charts in one message', () => {
		const chart = barChart([{ name: 'A', data: [{ label: 'Mon', value: 1 }] }], ['Mon']);

		expect(issues([chart, chart, chart])).toContain(
			'at most 2 data_visualization blocks per message; got 3',
		);
	});

	test('rejects ragged tables and an out-of-range row header', () => {
		expect(issues([table([[text('A'), text('B')], [text('a')]])])).toContain(
			"rows[1] has 1 cells; every row must match the header's 2",
		);
		expect(issues([table([[text('A')], [text('a')]], { row_header_column_index: 1 })])).toContain(
			'row_header_column_index 1 is not a column index; use an integer from 0 to 0, or omit it',
		);
	});

	test('rejects oversized tables (including coerced strings) instead of truncating them', () => {
		const long = 'x'.repeat(10_001);

		expect(issues([table([[text('A')], [text(long)]]), table([['B'], [long]])])).toEqual([
			expect.stringMatching(/data_table cells total 20004 characters/),
		]);
	});

	test('normalizes bare table cells and header text', () => {
		const result = v.safeParse(replyBlocksSchema, [
			{ type: 'header', text: 'Weekly build health' },
			{
				type: 'header',
				text: { type: 'plain_text', text: 'Unchanged', emoji: false },
			},
			table([
				['Job', { type: 'raw_text', text: 'Minutes' }],
				['lint', { type: 'raw_number', value: 1.5, text: '1.5' }],
				['fmt', 2],
			]),
		]);

		expect(result).toMatchObject({
			success: true,
			output: [
				{ type: 'header', text: { type: 'plain_text', text: 'Weekly build health' } },
				{ type: 'header', text: { type: 'plain_text', text: 'Unchanged', emoji: false } },
				{
					type: 'data_table',
					caption: 'Results',
					rows: [
						[
							{ type: 'raw_text', text: 'Job' },
							{ type: 'raw_text', text: 'Minutes' },
						],
						[
							{ type: 'raw_text', text: 'lint' },
							{ type: 'raw_number', value: 1.5, text: '1.5' },
						],
						[
							{ type: 'raw_text', text: 'fmt' },
							{ type: 'raw_number', value: 2 },
						],
					],
				},
			],
		});
	});

	test('rejects empty cells and bare text where the object type is ambiguous', () => {
		expect(issues([table([[''], ['a']])])).toEqual([expect.stringMatching(/received ""/)]);
		expect(issues([{ type: 'header', text: '' }])).toEqual([expect.stringMatching(/received ""/)]);
		expect(issues([{ type: 'header', text: { type: 'mrkdwn', text: 'Weekly' } }])).toEqual([
			expect.stringMatching(/type/i),
		]);
		expect(issues([{ type: 'section', text: 'hello' }])).toEqual([expect.stringMatching(/type/i)]);
		expect(issues([{ type: 'context', elements: ['source'] }])).toEqual([
			expect.stringMatching(/type/i),
		]);
	});

	test('rejects markdown text over the message character limit', () => {
		expect(issues([{ type: 'markdown', text: 'x'.repeat(12_001) }])).toContain(
			'markdown blocks total 12001 characters; shorten them to at most 12000',
		);
	});

	test('tool json schema admits string and number table cells', () => {
		expect(toJsonSchema(replyBlocksSchema, { errorMode: 'ignore' })).toMatchObject({
			items: {
				oneOf: expect.arrayContaining([
					expect.objectContaining({
						properties: expect.objectContaining({
							type: { const: 'header' },
							text: {
								anyOf: expect.arrayContaining([
									expect.objectContaining({
										properties: expect.objectContaining({ type: { const: 'plain_text' } }),
									}),
									expect.objectContaining({ type: 'string', minLength: 1, maxLength: 150 }),
								]),
							},
						}),
					}),
					expect.objectContaining({
						properties: expect.objectContaining({
							type: { const: 'data_table' },
							rows: expect.objectContaining({
								items: expect.objectContaining({
									items: {
										anyOf: expect.arrayContaining([
											expect.objectContaining({ type: 'string', minLength: 1 }),
											expect.objectContaining({ type: 'number' }),
											expect.objectContaining({
												oneOf: expect.arrayContaining([
													expect.objectContaining({
														properties: expect.objectContaining({ type: { const: 'raw_text' } }),
													}),
													expect.objectContaining({
														properties: expect.objectContaining({ type: { const: 'raw_number' } }),
													}),
												]),
											}),
										]),
									},
								}),
							}),
						}),
					}),
				]),
			},
		});
	});

	test('rejects duplicate block ids', () => {
		expect(
			issues([
				{ type: 'divider', block_id: 'x' },
				{ type: 'divider', block_id: 'x' },
			]),
		).toContain('block_id "x" is not unique');
	});
});
