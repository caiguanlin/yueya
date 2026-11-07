import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router'
import {
  ArrowDown,
  ArrowUp,
  BookOpen,
  ChevronRight,
  Download,
  FolderInput,
  FolderPlus,
  Plus,
  Search,
  Square,
  SquareCheck,
  Trash2,
  Upload,
} from 'lucide-react'
import { coursewareApi, folderApi, projectApi } from '../../api/books'
import { bookActionApi } from '../../api/projectFiles'
import type { BookFolder, BookProject } from '../../api/types'
import { FolderCard, ProjectCard, type CardAction } from './ProjectCard'
import CreateBookDialog from './CreateBookDialog'
import { MoveDialog, NameDialog, ProjectDetailDialog } from './WorkbenchDialogs'

type SortKey = 'createdAt' | 'title'

type Modal =
  | { kind: 'newFolder' }
  | { kind: 'renameFolder'; folder: BookFolder }
  | { kind: 'move'; projectIds: string[]; folderIds: string[] }
  | { kind: 'detail'; project: BookProject }
  | null

const collator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' })

export default function PictureBooksPage() {
  const { folderId = null } = useParams()
  const navigate = useNavigate()
  const [folders, setFolders] = useState<BookFolder[]>([])
  const [projects, setProjects] = useState<BookProject[] | null>(null)
  const [keyword, setKeyword] = useState('')
  const [sort, setSort] = useState<SortKey>('createdAt')
  const [order, setOrder] = useState<'asc' | 'desc'>('desc')
  const [selectedProjects, setSelectedProjects] = useState<Set<string>>(new Set())
  const [selectedFolders, setSelectedFolders] = useState<Set<string>>(new Set())
  const [createOpen, setCreateOpen] = useState(false)
  const [modal, setModal] = useState<Modal>(null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [opening, setOpening] = useState<string | null>(null)
  const openingRef = useRef<string | null>(null)
  const importInput = useRef<HTMLInputElement>(null)

  const kw = keyword.trim()
  const searching = kw.length > 0

  const load = useCallback(async () => {
    try {
      const [fs, ps] = await Promise.all([folderApi.list(), projectApi.list({ folderId, keyword: kw, sort, order })])
      setFolders(fs)
      setProjects(ps)
      setError(null)
    } catch (e) {
      setError((e as Error).message)
      setProjects((prev) => prev ?? [])
    }
  }, [folderId, kw, sort, order])

  useEffect(() => {
    load()
  }, [load])

  // 切换文件夹或搜索时清除选中项
  useEffect(() => {
    setSelectedProjects(new Set())
    setSelectedFolders(new Set())
  }, [folderId, kw])

  useEffect(() => {
    if (!notice) return
    const t = setTimeout(() => setNotice(null), 4000)
    return () => clearTimeout(t)
  }, [notice])

  // 有制作中的项目时每 3 秒刷新一次
  const hasRunning = projects?.some((p) => p.status === 'processing' || p.status === 'uploading')
  useEffect(() => {
    if (!hasRunning) return
    const t = setInterval(load, 3000)
    return () => clearInterval(t)
  }, [hasRunning, load])

  const childFolders = useMemo(() => {
    const list = searching
      ? folders.filter((f) => f.name.toLowerCase().includes(kw.toLowerCase()))
      : folders.filter((f) => (f.parentId ?? null) === folderId)
    const dir = order === 'asc' ? 1 : -1
    return [...list].sort((a, b) =>
      sort === 'title'
        ? dir * collator.compare(a.name, b.name)
        : dir * (new Date(a.updatedAt ?? a.createdAt).getTime() - new Date(b.updatedAt ?? b.createdAt).getTime()),
    )
  }, [folders, folderId, searching, kw, sort, order])

  const sortedProjects = useMemo(() => {
    if (!projects) return null
    const dir = order === 'asc' ? 1 : -1
    return [...projects].sort((a, b) =>
      sort === 'title'
        ? dir * collator.compare(a.title, b.title)
        : dir * (new Date(a.updatedAt ?? a.createdAt).getTime() - new Date(b.updatedAt ?? b.createdAt).getTime()),
    )
  }, [projects, sort, order])

  const folderItemCount = useMemo(() => {
    const m = new Map<string, number>()
    for (const f of folders) if (f.parentId) m.set(f.parentId, (m.get(f.parentId) ?? 0) + 1)
    return m
  }, [folders])

  const crumbs = useMemo(() => {
    const byId = new Map(folders.map((f) => [f.id, f]))
    const list: BookFolder[] = []
    for (let cur = folderId ? byId.get(folderId) : undefined; cur; cur = cur.parentId ? byId.get(cur.parentId) : undefined) {
      list.unshift(cur)
    }
    return list
  }, [folders, folderId])

  // 原版切到另一个排序键时固定回到升序，再点同一个键才切换升降
  function toggleSort(key: SortKey) {
    if (sort === key) setOrder(order === 'asc' ? 'desc' : 'asc')
    else {
      setSort(key)
      setOrder('asc')
    }
  }

  async function run(label: string, fn: () => Promise<void>) {
    setBusy(label)
    setError(null)
    try {
      await fn()
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(null)
    }
  }

  const clearSelection = () => {
    setSelectedProjects(new Set())
    setSelectedFolders(new Set())
  }

  async function importCourseware(file: File | undefined) {
    if (!file) return
    await run('import', async () => {
      const list = await coursewareApi.import(file, folderId)
      setNotice(`已导入 ${list.length} 个项目`)
      await load()
    })
  }

  async function exportCourseware(projectIds: string[], folderIds: string[]) {
    if (projectIds.length === 0 && folderIds.length === 0) return
    await run('export', async () => {
      const r = await coursewareApi.export(projectIds, folderIds)
      const a = document.createElement('a')
      a.href = r.url
      a.download = r.fileName
      a.rel = 'noopener'
      document.body.appendChild(a)
      a.click()
      a.remove()
      setNotice(`已生成课件包：${r.fileName}`)
    })
  }

  async function deleteItems(projectIds: string[], folderIds: string[]) {
    const parts = []
    if (folderIds.length) parts.push(`${folderIds.length} 个文件夹（其中内容将移到上一级）`)
    if (projectIds.length) parts.push(`${projectIds.length} 个项目（关联的书籍和音频文件也会删除）`)
    if (!window.confirm(`确定永久删除 ${parts.join('、')}？`)) return
    await run('delete', async () => {
      for (const id of folderIds) await folderApi.remove(id)
      if (projectIds.length) await projectApi.batchDelete(projectIds)
      clearSelection()
      await load()
    })
  }

  async function moveItems(projectIds: string[], folderIds: string[], target: string | null) {
    for (const id of folderIds) await folderApi.move(id, target)
    if (projectIds.length) await projectApi.move(projectIds, target)
    clearSelection()
    await load()
  }

  function retry(id: string) {
    if (!window.confirm('重新制作该项目？')) return
    run('retry', async () => {
      await projectApi.retry(id)
      await load()
    })
  }

  /** 卡片点击：先请求 /reader 做资格检查，成功才进入阅读器；失败显示服务端返回的原版错误文字。 */
  async function openReader(p: BookProject) {
    if (openingRef.current) return
    openingRef.current = p.id
    setOpening(p.id)
    setError(null)
    try {
      await bookActionApi.reader(p.id)
      navigate(`/reader/${p.id}`)
    } catch (e) {
      setError((e as Error).message)
    } finally {
      openingRef.current = null
      setOpening(null)
    }
  }

  function onProjectAction(p: BookProject, a: CardAction) {
    switch (a) {
      case 'detail':
        setModal({ kind: 'detail', project: p })
        break
      case 'realign':
        if (!window.confirm(`重新计算「${p.title}」的句子对齐？只重跑对齐步骤，不会重新识别文字与音频。`)) return
        run('realign', async () => {
          await projectApi.realign(p.id)
          setNotice('已开始重新对齐')
          await load()
        })
        break
      case 'review':
        navigate(`/picture-books/${p.id}/review`)
        break
      case 'redub':
        if (!window.confirm('按校稿重新配音？已有配音将被覆盖。')) return
        run('redub', async () => {
          await projectApi.realign(p.id)
          setNotice('已开始重新配音')
          await load()
        })
        break
      case 'retry':
        retry(p.id)
        break
      case 'delete':
        deleteItems([p.id], [])
        break
    }
  }

  function onFolderAction(f: BookFolder, a: 'rename' | 'move' | 'export' | 'delete') {
    if (a === 'rename') setModal({ kind: 'renameFolder', folder: f })
    else if (a === 'move') setModal({ kind: 'move', projectIds: [], folderIds: [f.id] })
    else if (a === 'export') exportCourseware([], [f.id])
    else deleteItems([], [f.id])
  }

  const toggle = (set: React.Dispatch<React.SetStateAction<Set<string>>>, id: string) =>
    set((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })

  const allProjectIds = sortedProjects?.map((p) => p.id) ?? []
  const allFolderIds = childFolders.map((f) => f.id)
  const totalItems = allProjectIds.length + allFolderIds.length
  const selectedCount = selectedProjects.size + selectedFolders.size
  const allSelected = totalItems > 0 && selectedCount === totalItems
  const isEmpty = sortedProjects !== null && totalItems === 0
  const exportableSelected =
    [...selectedProjects].some((id) => projects?.find((p) => p.id === id)?.status === 'completed') || selectedFolders.size > 0

  // 工具栏左侧的地点：根目录只有「工作台」，进文件夹后变成路径，末级加粗；搜索时末级显示关键词
  const crumbLink = 'truncate text-slate-500 transition-colors hover:text-slate-800'
  const crumbCurrent = 'truncate font-bold text-slate-900'
  const atRoot = crumbs.length === 0 && !searching
  const location = (
    <nav className="flex min-w-0 items-center gap-1.5 text-xl leading-none" aria-label="当前位置">
      <Link to="/picture-books" className={`shrink-0 ${atRoot ? crumbCurrent : crumbLink}`}>
        工作台
      </Link>
      {crumbs.map((f, i) => (
        <span key={f.id} className="flex min-w-0 items-center gap-1.5">
          <ChevronRight size={18} className="shrink-0 text-slate-300" />
          <Link to={`/picture-books/folder/${f.id}`} className={i === crumbs.length - 1 && !searching ? crumbCurrent : crumbLink}>
            {f.name}
          </Link>
        </span>
      ))}
      {searching && (
        <span className="flex min-w-0 items-center gap-1.5">
          <ChevronRight size={18} className="shrink-0 text-slate-300" />
          <span className={crumbCurrent}>搜索“{kw}”</span>
        </span>
      )}
    </nav>
  )

  // 幽灵按钮：xl 以下只留图标，避免 1024 宽时工具栏折行
  const ghost =
    'flex h-9 shrink-0 items-center gap-1.5 rounded-full px-3 text-sm text-slate-600 transition-colors hover:bg-canvas-fill disabled:opacity-50 xl:px-4'
  const actionButtons = (
    <div className="flex shrink-0 items-center gap-1">
      <button disabled={busy === 'import'} onClick={() => importInput.current?.click()} className={ghost} title="导入课件">
        <Upload size={16} />
        <span className="hidden xl:inline">{busy === 'import' ? '导入中…' : '导入课件'}</span>
      </button>
      <button onClick={() => setModal({ kind: 'newFolder' })} className={ghost} title="新建文件夹">
        <FolderPlus size={16} />
        <span className="hidden xl:inline">新建文件夹</span>
      </button>
      <button
        onClick={() => setCreateOpen(true)}
        className="ml-2 flex h-9 shrink-0 items-center gap-1.5 rounded-full bg-indigo-600 px-4 text-sm font-bold text-white shadow-sm transition-colors hover:bg-indigo-700"
      >
        <Plus size={16} /> 制作项目
      </button>
    </div>
  )

  // 选中后替换右侧动作区
  const batchBar = (
    <div className="flex shrink-0 items-center gap-1 rounded-full bg-indigo-50 px-2 py-1 text-sm text-indigo-700">
      <span className="px-2 font-bold">已选 {selectedCount} 项</span>
      <button
        disabled={!exportableSelected || busy === 'export'}
        onClick={() => exportCourseware([...selectedProjects], [...selectedFolders])}
        title={exportableSelected ? '导出为课件包' : '仅已完成的项目可导出'}
        className="flex items-center gap-1 rounded-full px-3 py-1 hover:bg-indigo-100 disabled:opacity-40"
      >
        <Download size={14} /> {busy === 'export' ? '导出中…' : '导出课件'}
      </button>
      <button
        onClick={() => setModal({ kind: 'move', projectIds: [...selectedProjects], folderIds: [...selectedFolders] })}
        className="flex items-center gap-1 rounded-full px-3 py-1 hover:bg-indigo-100"
      >
        <FolderInput size={14} /> 移动
      </button>
      <button
        disabled={busy === 'delete'}
        onClick={() => deleteItems([...selectedProjects], [...selectedFolders])}
        className="flex items-center gap-1 rounded-full px-3 py-1 text-rose-700 hover:bg-rose-50"
      >
        <Trash2 size={14} /> 删除
      </button>
      <button onClick={clearSelection} className="rounded-full px-3 py-1 text-slate-600 hover:bg-indigo-100">
        取消
      </button>
    </div>
  )

  return (
    <>
      {/* 一行工具栏：地点 · 搜索 · 排序 · 全选 ｜ 动作。与下方网格共用 max-w-7xl 容器对齐；底色同画布，滚动时只靠下边线分层 */}
      <header className="sticky top-0 z-10 border-b border-canvas-line bg-canvas/85 backdrop-blur">
        <div className="mx-auto flex h-16 w-full max-w-7xl items-center gap-2 px-8 xl:gap-3">
          {location}

          {/* 搜索框可收缩到 96px，窄屏下让位给面包屑或批量操作条 */}
          <label className="ml-3 flex h-9 w-44 min-w-24 shrink items-center gap-2 rounded-full border border-card-line bg-white px-3.5 text-slate-400 focus-within:border-card-line-hover xl:w-64">
            <Search size={15} className="shrink-0" />
            <input
              value={keyword}
              onChange={(e) => setKeyword(e.target.value)}
              placeholder="搜索绘本 / 文件夹"
              className="w-full min-w-0 bg-transparent text-sm text-slate-800 outline-none placeholder:text-slate-400"
            />
          </label>

          {/* 原版顺序是 名称、日期，默认按日期降序 */}
          <div className="flex h-8 shrink-0 items-center gap-0.5 rounded-full bg-canvas-fill p-[3px]">
            {(['title', 'createdAt'] as const).map((k) => (
              <button
                key={k}
                onClick={() => toggleSort(k)}
                className={`flex h-full items-center gap-1 rounded-full px-3 text-[13px] transition-colors ${
                  sort === k ? 'bg-white font-semibold text-slate-800 shadow-sm' : 'text-slate-600 hover:text-slate-800'
                }`}
              >
                {k === 'createdAt' ? '日期' : '名称'}
                {sort === k && (order === 'asc' ? <ArrowUp size={12} /> : <ArrowDown size={12} />)}
              </button>
            ))}
          </div>

          <button
            disabled={totalItems === 0}
            onClick={() => {
              if (allSelected) clearSelection()
              else {
                setSelectedProjects(new Set(allProjectIds))
                setSelectedFolders(new Set(allFolderIds))
              }
            }}
            title={allSelected ? '取消全选' : '全选'}
            className="flex h-8 shrink-0 items-center gap-1.5 rounded-lg px-2.5 text-[13px] text-slate-500 transition-colors hover:bg-canvas-fill hover:text-slate-700 disabled:opacity-40 disabled:hover:bg-transparent"
          >
            {allSelected ? <SquareCheck size={15} className="text-indigo-600" /> : <Square size={15} />}
            <span className="hidden xl:inline">{allSelected ? '取消全选' : '全选'}</span>
          </button>

          <div className="ml-auto shrink-0">{selectedCount > 0 ? batchBar : actionButtons}</div>
        </div>
      </header>

      <input
        ref={importInput}
        type="file"
        accept=".nexusbookpkg,.zip"
        hidden
        onChange={(e) => {
          importCourseware(e.target.files?.[0])
          e.target.value = ''
        }}
      />

      <div className="flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-7xl px-8 pb-20 pt-7">
          {error && (
            <div className="mb-4 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-600">{error}</div>
          )}
          {notice && (
            <div className="mb-4 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-700">{notice}</div>
          )}

          {sortedProjects === null ? (
            <div className="grid grid-cols-1 gap-6 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4">
              {Array.from({ length: 4 }, (_, i) => (
                <div key={i} className="h-48 animate-pulse rounded-3xl bg-canvas-skeleton" />
              ))}
            </div>
          ) : isEmpty ? (
            // 空状态排版照原版构建代码：w-20 图标块 + 标题 + 说明，仅非搜索态显示两个按钮
            <div className="flex flex-col items-center justify-center py-28 text-center">
              <div className="mb-5 flex h-20 w-20 items-center justify-center rounded-3xl bg-indigo-50">
                <BookOpen size={36} className="text-indigo-400" />
              </div>
              <h2 className="text-lg font-bold text-slate-800">{searching ? '没有找到匹配的内容' : '还没有绘本，开始创作吧'}</h2>
              <p className="mt-2 max-w-sm text-sm text-slate-500">
                {searching ? '换个关键词试试，书名、简介、画风都可以搜索。' : '可以先新建文件夹整理素材，也可以直接制作一本绘本项目。'}
              </p>
              {!searching && (
                <div className="mt-6 flex items-center gap-3">
                  <button
                    onClick={() => setModal({ kind: 'newFolder' })}
                    className="flex items-center gap-1.5 rounded-full border border-card-line bg-white px-4 py-2 text-sm font-semibold text-slate-600 transition-all hover:border-indigo-200 hover:text-indigo-600"
                  >
                    <FolderPlus size={16} /> 新建文件夹
                  </button>
                  <button
                    onClick={() => setCreateOpen(true)}
                    className="flex items-center gap-1.5 rounded-full bg-indigo-600 px-4 py-2 text-sm font-semibold text-white shadow-sm transition-all hover:bg-indigo-700"
                  >
                    <Plus size={16} /> 制作项目
                  </button>
                </div>
              )}
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-6 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4">
              {childFolders.map((f) => (
                <FolderCard
                  key={f.id}
                  folder={f}
                  itemCount={folderItemCount.get(f.id)}
                  selected={selectedFolders.has(f.id)}
                  onOpen={() => {
                    setKeyword('')
                    navigate(`/picture-books/folder/${f.id}`)
                  }}
                  onToggleSelect={() => toggle(setSelectedFolders, f.id)}
                  onAction={(a) => onFolderAction(f, a)}
                />
              ))}
              {sortedProjects.map((p) => (
                <ProjectCard
                  key={p.id}
                  project={p}
                  selected={selectedProjects.has(p.id)}
                  opening={opening === p.id}
                  onToggleSelect={() => toggle(setSelectedProjects, p.id)}
                  onOpen={() => openReader(p)}
                  onReview={() => navigate(`/picture-books/${p.id}/review`)}
                  onRetry={() => retry(p.id)}
                  onEditor={() => navigate(`/picture-books/${p.id}/editor`)}
                  onAction={(a) => onProjectAction(p, a)}
                />
              ))}
            </div>
          )}
        </div>
      </div>

      <CreateBookDialog open={createOpen} folderId={folderId} onClose={() => setCreateOpen(false)} onCreated={load} />

      {modal?.kind === 'newFolder' && (
        <NameDialog
          title="新建文件夹"
          placeholder="文件夹名称"
          onClose={() => setModal(null)}
          onSubmit={async (name) => {
            await folderApi.create(name, folderId)
            await load()
          }}
        />
      )}
      {modal?.kind === 'renameFolder' && (
        <NameDialog
          title="重命名文件夹"
          initial={modal.folder.name}
          onClose={() => setModal(null)}
          onSubmit={async (name) => {
            await folderApi.rename(modal.folder.id, name)
            await load()
          }}
        />
      )}
      {modal?.kind === 'move' && (
        <MoveDialog
          folders={folders}
          excludeFolderIds={modal.folderIds}
          currentFolderId={searching ? undefined as unknown as null : folderId}
          count={modal.projectIds.length + modal.folderIds.length}
          onClose={() => setModal(null)}
          onSubmit={(target) => moveItems(modal.projectIds, modal.folderIds, target)}
        />
      )}
      {modal?.kind === 'detail' && <ProjectDetailDialog project={modal.project} onClose={() => setModal(null)} onChanged={load} />}
    </>
  )
}
