import { isChatImage, type ChatImage, type ImagePreview } from "@harelay/protocol";
import { createPortal } from "preact/compat";
import { useEffect, useState } from "preact/hooks";
import { getNet, store } from "../../app";
import { Dialog } from "../desktop/dialogs/Dialog";
import { ZoomPicture } from "../ZoomPicture";

interface Props {
  agentId: string;
  sid: string;
  image: ChatImage | ImagePreview;
  alt: string;
}

export function ChatPicture(props: Props) {
  const [open, setOpen] = useState(false);
  if (!props.image.preview) return <span class="sent-image-label">[图片]</span>;
  const thumb = `data:image/jpeg;base64,${props.image.preview}`;
  return <>
    <button type="button" class="chat-picture-thumb" aria-label={`查看${props.alt}`} aria-haspopup="dialog"
      onClick={() => setOpen(true)}><img src={thumb} alt={props.alt} /></button>
    {open && createPortal(<PictureDialog {...props} thumb={thumb} close={() => setOpen(false)} />, document.body)}
  </>;
}

function PictureDialog({ agentId, sid, image, alt, thumb, close }: Props & { thumb: string; close: () => void }) {
  const id = "originalId" in image ? image.originalId : undefined;
  const draft = "data" in image ? image : undefined;
  const online = store.agents.value[agentId]?.reachable;
  const [loaded, setLoaded] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    if (!id || !online || loaded) return;
    let active = true;
    setError("");
    getNet().request(agentId, { t: "chat_image", sid, imageId: id }).then(reply => {
      if (!active) return;
      if (reply.t !== "chat_image_data" || !isChatImage({ ...reply, preview: image.preview }))
        throw Error("工作机返回的图片无效");
      setLoaded(`data:${reply.mimeType};base64,${reply.data}`);
    }).catch(e => { if (active) setError(e instanceof Error ? e.message : "大图加载失败"); });
    return () => { active = false; };
  }, [agentId, sid, id, online, loaded, image.preview]);

  const full = draft ? `data:${draft.mimeType};base64,${draft.data}` : loaded;
  return <Dialog title="图片预览" wide onClose={close}
    footer={<button type="button" class="dk-btn ghost" onClick={close}>关闭</button>}>
    <ZoomPicture src={full || thumb} alt={alt} previewOnly={!full} />
    {!full && <small class="sub" role="status">{error || (!id ? "这条记录只保存了缩略图" :
      online ? "正在加载大图…" : "工作机离线，当前显示缩略图")}</small>}
  </Dialog>;
}
