/** @vitest-environment jsdom */
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup } from "@testing-library/preact";
import { ConfirmDialog, Modal, SegmentedControl } from "./ui";

afterEach(() => cleanup());

describe("interaction primitives", () => {
  it("renders an accessible modal and closes via Escape, backdrop or close button", () => {
    const onClose = vi.fn();
    render(
      <Modal open onClose={onClose} title="Edit key" description="Changes are local">
        <button>Inside</button>
      </Modal>,
    );
    const dialog = screen.getByRole("dialog");
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(screen.getByText("Edit key")).toBeTruthy();

    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);

    fireEvent.mouseDown(dialog.parentElement!);
    expect(onClose).toHaveBeenCalledTimes(2);

    fireEvent.click(screen.getByLabelText("Close"));
    expect(onClose).toHaveBeenCalledTimes(3);
  });

  it("requires explicit confirmation and reports the selected choice", () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    render(
      <ConfirmDialog
        open
        title="Delete key?"
        description="This cannot be undone"
        confirmLabel="Delete"
        cancelLabel="Cancel"
        onConfirm={onConfirm}
        onCancel={onCancel}
      />,
    );
    fireEvent.click(screen.getByText("Cancel"));
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("Delete"));
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it("exposes segmented control state with aria-pressed", () => {
    const onChange = vi.fn();
    render(
      <SegmentedControl
        value="a"
        label="View"
        options={[{ value: "a", label: "Alpha" }, { value: "b", label: "Beta" }]}
        onChange={onChange}
      />,
    );
    expect(screen.getByText("Alpha").getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(screen.getByText("Beta"));
    expect(onChange).toHaveBeenCalledWith("b");
  });
});
