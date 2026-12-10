# 音频与基频曲线维护说明

这套播放器由两半组成，**联网只发生在你本地生成素材时，访客浏览页面完全不依赖外部接口**：

| 环节 | 在哪里跑 | 要联网吗 | 产物 |
| --- | --- | --- | --- |
| `gen-audio.py` 调 edge-tts（微软免费神经语音，无 API key） | 你的电脑 | 要，走本机代理 `127.0.0.1:7990` | `content/pronunciation/audio/<slug>.mp3` + 同名 `.json` |
| F0 基频曲线、音节刻度、播放光点 | 访客浏览器，`waveform.inline.ts` 纯前端自相关算法 | **不要**，纯静态文件 | 无额外产物 |

## 云端生成（推荐：不依赖公司电脑，也不怕云电脑清零）

`gen-audio.py` 已经装进 GitHub Actions（`.github/workflows/generate-audio.yml`），跑在 GitHub 的免费托管 runner 上（public 仓库不收费），本机什么都不用装：

1. 在仓库网页上编辑 `scripts/gen-audio.py` 的 ITEMS（或本地改完 push），并在 `.md` 挂好 audio 标签；
2. 仓库 **Actions → Generate audio → Run workflow**，`slug` 留空生成全部、填单个 slug 只生成一条；
3. runner 自动装 edge-tts、联网合成、把 mp3/json 以 `github-actions[bot]` 身份提交回仓库；这个提交会自动触发 Pages 部署，约 1 分钟后线上生效。

公司电脑、宿舍电脑、会清零的云主机都只是"编辑器"，真正的执行环境在 GitHub 上，换任何设备都不影响。本地 Python 流程保留为离线备用方案。

## 曲线图例（教学含义）

- **实线发光绿线**：实际测到浊音的基频；**虚线**：辅音持阻（如 /k/ /s/）造成的短停顿，已插值桥接；**点状细线**：词/句之间的真实停顿，只提示走向、不假装那里有声音。
- 曲线下方三角 + 数字是音节序号：**绿色加粗 = primary stress ˈ**，**紫色 = secondary stress ˌ**，灰色 = 弱读音节；竖直虚线是音节分界。
- 所有播放器共用一条固定 semitone 轴（`waveform.inline.ts` 里 `AXIS_ST_MIN/MAX = ±11`，按全语料实测范围校准），所以不同播放器的曲线纵向幅度可以直接横向比较，不会各自拉伸成"看起来一样"。
- 句子播放器的**浅色阴影带 = nucleus**；曲线上的 `st` 小芯片是**实测**音高滑动（半音）：Falling 取 nucleus 头→尾 Δ，Rising 取头→峰 Δ（TTS 的疑问升调常落在 nucleus 内部而非句尾），Fall-rise 再补一个谷→后词入口的反弹 Δ。
- **批量 QC**：芯片绿色 = 实测与手写 tone 一致；红色 = 规则不符（falling 需 Δ≤−3；rising 需峰涨≥+3.5 且尾跌≥−3.5；fall-rise 需深跌≤−4 且后续反弹≥+4），同时 console 会 warn。批量加句子后逐条播放一遍，见红就检查文本标点或重音位置，不用人肉听每条。
- 句子播放器右上角的 badge（Falling ↘ / Rising ↗ / Fall-rise ↘↗）是手写权威标注，曲线和 Δ 数字是客观证据，不要改成自动判定（TTS 句末 glide 因人而异，启发式已验证不可靠）。

## 添加一个单词（3 步）

1. 在 `gen-audio.py` 的 `ITEMS` 里加一条五元组。新条目推荐用**简写音节串**，不用再写 tuple：

   ```python
   ("economic", "economic", "word", ",e·co·'nom·ic", None),
   ```

   简写规则：`·`（或 `-`）分音节，空格分单词；音节前缀 `'` = 主重音，`,` = 次重音，不加 = 弱读。
   重音在哪个音节只有人知道，必须手写；各音节的时间轴由脚本按拼写长度加权自动切。

2. 生成（可只跑这一个 slug，不必全部重生成）：

   ```powershell
   $env:HTTPS_PROXY='http://127.0.0.1:7990'; $env:HTTP_PROXY=$env:HTTPS_PROXY
   python scripts/gen-audio.py economic
   ```

   脚本会校验 edge-tts 返回的词数与 plan 是否一致，不一致直接报错（例如缩写被 TTS 合并），按提示调整。

3. 在对应的 `.md` 里挂音频标签（路径相对 markdown 文件）：

   ```html
   <audio data-wave controls preload="none" src="audio/economic.mp3"></audio>
   ```

## 添加一个句子

`mode` 用 `"sentence"`，plan 是按朗读顺序的单词（空格分隔，nucleus 词加 `'`），第 5 项写 tone：

```python
("list-fall", "We checked the seals.", "sentence",
 "We checked the 'seals", "falling"),  # tone: falling | rising | fall-rise
```

句末标点会影响 TTS 语调：陈述用 `.`，yes/no 疑问用 `?`，保留/转折用 `,...`。

## 构建与上线

```powershell
npx quartz build                              # 本地自检，0 错误再提交
git add -A; git commit -m "..."; git push     # 推送走 NO_PROXY 直连，见下
```

```powershell
$env:NO_PROXY='github.com,*.github.com,objects.githubusercontent.com'
git -c http.proxy= -c https.proxy= push origin main
```

Push 后 GitHub Actions 自动部署 Pages，约 1 分钟；线上强刷验收。`quartz/.quartz-cache/` 的构建抖动提交前 `git checkout` 还原，不要入库。

## 排错

- edge-tts 超时/无 WordBoundary：确认代理在监听；必须保留 `boundary="WordBoundary"`（默认 SentenceBoundary 返回空）。
- 页面有播放器但没曲线：检查同名 `.json` 是否随 mp3 一起提交、侧车 `units` 数量与音频实际词数是否一致。
- 曲线毛糙：先确认 mp3 是干净 TTS 人声（自相关追踪对真人嘈杂录音本就更弱）；平滑参数在 `waveform.inline.ts` 顶部（`MAX_FILL_GAP`、median3 + smooth5）。
