/** 正文里用「@名字」点到的成员，不分大小写。先认长的名字：「@小王的 Codex」点的是 Codex，不是小王 */
export function mentionedIn(text: string, members: { id: string; name: string }[]): string[] {
  const ids: string[] = []
  for (const name of [...new Set(members.map((m) => m.name.toLowerCase()))].sort((a, b) => b.length - a.length)) {
    const rest = text.replace(new RegExp(`@${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'gi'), ' ')
    if (rest === text) continue
    ids.push(...members.filter((m) => m.name.toLowerCase() === name).map((m) => m.id))
    text = rest
  }
  return ids
}
