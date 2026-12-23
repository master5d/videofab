// inject.mjs — внедрение сбоев и мутантов в ПРОЦЕСС станции снаружи
//
// Зачем снаружи: мутационный тест, который правит ТЕКСТ станции, ломается при любой правке этой строки позже, а подмену ffmpeg нельзя положить в PATH: на Windows станция зовёт ffmpeg без оболочки и находит
// только .exe. Здесь тест не знает ни текста станции, ни её lib; каждое внедрение спит, пока не задана своя переменная.
import cp from "node:child_process";
import { syncBuiltinESMExports } from "node:module";

const FFMPEG_FAIL = process.env.VF_INJECT_FFMPEG_FAIL;
if (FFMPEG_FAIL !== undefined) {
  const real = cp.spawnSync;
  cp.spawnSync = (command, args, options) => {
    if (command === "ffmpeg" && Array.isArray(args) && args.at(-1) !== "-") {
      const stderr = "fake-ffmpeg: рендер подменён стендом\nвторая строка\n";
      return { pid: 0, status: Number(FFMPEG_FAIL), signal: null, stdout: "", stderr, output: [null, "", stderr] };
    }
    return real(command, args, options);
  };
  syncBuiltinESMExports(); // станции берут spawnSync именованным импортом — привязка обновляется только так
}

