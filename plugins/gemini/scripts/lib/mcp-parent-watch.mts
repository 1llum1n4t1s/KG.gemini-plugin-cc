// MCP サーバーが companion を起動するときの preload。
// サーバーが IPC を切るか消えたら、シグナルを受けたときと同じ手順で agy を止めて終わる。
process.on("disconnect", () => {
  if (!process.emit("SIGTERM")) process.exit(1);
});
// 監視だけのために companion の終了を遅らせない。
(process.channel as { unref?: () => void } | undefined)?.unref?.();

export {};
