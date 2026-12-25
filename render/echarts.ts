import * as echarts from 'echarts';
import { parseJsonObject, visualRoot } from './visual.ts';

const WIDTH = 960;

const HEIGHT = 540;

window.renderVisual = async (source) => {
	const option = parseJsonObject(source, 'ECharts options');

	const root = visualRoot();
	root.style.width = `${WIDTH}px`;
	root.style.height = `${HEIGHT}px`;
	const chart = echarts.init(root, undefined, { renderer: 'svg' });

	await new Promise<void>((resolve) => {
		chart.on('finished', () => resolve());
		chart.setOption({ ...option, animation: false });
	});
};
