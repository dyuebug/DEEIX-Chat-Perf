package llm

import "strings"

// 每次流读取独占一组缓冲区。通过指针接收事件，避免复制已经写入的 Builder。
type streamTextBuffers struct {
	text, reasoning, summary strings.Builder
}

// 每次追加都立即更新结果，保证回调和中断能读到最新内容。
// 完整快照可能替换某个字段，此时以替换后的内容为下一段的起点。
func appendStreamText(dst *string, buf *strings.Builder, delta string) {
	if delta == "" {
		return
	}
	if *dst == "" {
		*dst = delta
		return
	}
	if *dst != buf.String() {
		buf.Reset()
		buf.Grow(len(*dst) + len(delta))
		buf.WriteString(*dst)
	}
	buf.WriteString(delta)
	*dst = buf.String()
}
