import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';

const maxFrames = 120;

function run(command, args) {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    maxBuffer: 4 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command}: ${result.stderr.trim()}`);
  return result;
}

async function reviewVideo([input, output, startArg = '0', endArg, intervalArg, ...extra]) {
  if (!input || !output || extra.length > 0) {
    throw new Error('Uso: node scripts/catalogue/review-video.mjs <vídeo> <nova pasta> [início [fim [intervalo]]]');
  }

  const source = resolve(input);
  const destination = resolve(output);
  const initialStat = await stat(source);
  if (!initialStat.isFile()) throw new Error('Informe um arquivo de vídeo local.');

  const { stdout } = run('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', source]);
  const { streams, format } = JSON.parse(stdout);
  const video = streams.find((stream) => stream.codec_type === 'video' && !stream.disposition?.attached_pic);
  const duration = Number(video?.duration ?? format.duration);
  if (!video || !Number.isFinite(duration) || duration <= 0) {
    throw new Error('O arquivo precisa ter uma faixa de vídeo e duração conhecida.');
  }

  const start = Number(startArg);
  const end = endArg === undefined ? duration : Number(endArg);
  const interval = intervalArg === undefined ? Math.ceil((end - start) / maxFrames) : Number(intervalArg);
  if (![start, end, interval].every(Number.isFinite) || start < 0 || end <= start || end > duration || interval <= 0) {
    throw new Error('Informe início, fim e intervalo em segundos, usando ponto decimal. O recorte deve caber no vídeo.');
  }
  if (Math.ceil((end - start) / interval) > maxFrames) {
    throw new Error(`Selecione um recorte menor ou aumente o intervalo. Limite de ${maxFrames} quadros.`);
  }

  await mkdir(destination, { mode: 0o700 });
  try {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(source)) hash.update(chunk);

    const filter = `setpts=PTS-STARTPTS,select='gte(t,${start})*lt(t,${end})*if(isnan(prev_selected_t),1,gte(t-prev_selected_t,${interval}))',scale=480:320:force_original_aspect_ratio=decrease:force_divisible_by=2,showinfo`;
    const { stderr } = run('ffmpeg', [
      '-hide_banner', '-nostdin', '-i', source, '-map', `0:${video.index}`, '-an', '-sn', '-vf', filter,
      '-fps_mode', 'vfr', '-frames:v', String(maxFrames), '-pix_fmt', 'yuvj420p', '-q:v', '3',
      join(destination, 'frame-%03d.jpg'),
    ]);
    const times = Array.from(stderr.matchAll(/\bn:\s*\d+\s+pts:\s*-?\d+\s+pts_time:\s*(\S+)/g), (match) => Number(match[1]));
    const images = (await readdir(destination)).filter((name) => /^frame-\d+\.jpg$/.test(name)).sort();
    if (images.length === 0 || images.length !== times.length || !times.every(Number.isFinite)) {
      throw new Error('O recorte não gerou quadros com horários verificáveis. Confira o vídeo e o intervalo.');
    }
    const finalStat = await stat(source);
    if (finalStat.size !== initialStat.size || finalStat.mtimeMs !== initialStat.mtimeMs || finalStat.ino !== initialStat.ino) {
      throw new Error('O arquivo mudou durante a extração. Execute novamente com a versão definitiva.');
    }

    const frames = images.map((file, index) => ({ file, seconds: times[index] }));
    const report = {
      source: { file: basename(source), sha256: hash.digest('hex'), durationSeconds: duration },
      audioTracks: streams.filter((stream) => stream.codec_type === 'audio').length,
      subtitleTracks: streams.filter((stream) => stream.codec_type === 'subtitle').length,
      range: { start, end, interval },
      frames,
    };
    const figures = frames.map(({ file, seconds }) => `
      <figure><img src="${file}" alt="Quadro em ${seconds} s" loading="lazy"><figcaption>${seconds} s</figcaption></figure>`);
    await writeFile(join(destination, 'review.json'), `${JSON.stringify(report, null, 2)}\n`);
    await writeFile(join(destination, 'index.html'), `<!doctype html>
<html lang="pt-BR"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Quadros para revisão do vídeo</title>
<style>
  body { margin: 24px; color: #101826; background: #f5f7fa; font-family: system-ui, sans-serif; }
  main { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(220px, 100%), 1fr)); gap: 16px; }
  figure { margin: 0; } img { width: 100%; display: block; } figcaption { padding: 4px 0; }
</style>
<h1>Quadros para revisão do vídeo</h1>
<p>Use os horários para localizar cada trecho no vídeo original. A grade não inclui o áudio.</p>
<main>${figures.join('')}</main>
</html>\n`);
    console.log(`${frames.length} quadros em ${join(destination, 'index.html')}`);
  } catch (error) {
    await rm(destination, { recursive: true, force: true });
    throw error;
  }
}

try {
  await reviewVideo(process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
