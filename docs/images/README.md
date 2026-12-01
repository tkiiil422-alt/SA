# 项目展示图片

本目录存放 README 中使用的展示图片：

| 文件 | 用途 |
| --- | --- |
| `banner.png` | 项目横幅（标题 + 定位 + 能力标签） |
| `features.png` | 六大核心能力一览 |
| `architecture.png` | 五层架构总览图 |

图片由 `src/` 下的 HTML 源文件通过 headless Chrome 截图生成，文字清晰且便于修改。

## 重新生成

在 Windows 上执行（按需修改窗口尺寸与输出路径）：

```powershell
$chrome = 'C:\Program Files\Google\Chrome\Application\chrome.exe'
$base = 'file:///F:/SUPER%20AGENT/superagent/docs/images/src/'
$jobs = @(
  @{ u='banner.html';      o='F:\SUPER AGENT\superagent\docs\images\banner.png';      s='1600,500'  },
  @{ u='architecture.html';o='F:\SUPER AGENT\superagent\docs\images\architecture.png';s='1600,1100' },
  @{ u='features.html';    o='F:\SUPER AGENT\superagent\docs\images\features.png';    s='1600,1180' }
)
foreach ($j in $jobs) {
  & $chrome --headless=new --disable-gpu --no-sandbox --hide-scrollbars `
    "--screenshot=$($j.o)" "--window-size=$($j.s)" ($base + $j.u)
}
```

其他平台可将 `chrome.exe` 替换为本机 Chrome / Edge 路径，并使用对应的 `file://` 路径。
