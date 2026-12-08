/** Original Platform demand boundary. The main bundle evaluates each module on demand. */
export { loadMediaPlaybackHost, loadNativeEditorPresentation } from './host-code';

export const loadWorkspaceSession = () => import('./workspace-session');
export const loadWorkspaceView = () => import('./view/mount-view');
export const loadNativeMarkdown = () => import('./view/native-markdown-viewer');
export const loadNativeWebViewer = () => import('./view/native-web-viewer-mount');
export const loadNativePdfViewer = () => import('./view/native-pdf-viewer');
export const loadNativeSpreadsheetViewer = () => import('./view/native-spreadsheet-viewer');
export const loadNativeWordViewer = () => import('./view/native-word-viewer');
export const loadNativePresentationViewer = () => import('./view/native-presentation-viewer');
export const loadNativeNoteAdapter = () => import('./view/native-audio-notes');
export const loadMarkdownDocumentAccess = () => import('./markdown/markdown-document-access');
export const loadMediaResourceUrl = () => import('./kanban-attachment-files');
export const loadNativeAudioNotes = () => import('@/data/markdown/audio-notes');
export const loadNativeAudioSubtitles = () => import('@/data/markdown/audio-subtitles');
export const loadNativeMarkdownReferences = () => import('@/data/markdown');
export const loadMediaPreviewSession = async () =>
  (await import('@/sources/media')).createImagePreviewSession();
export const loadHostPreferences = () => import('./host-preferences');
