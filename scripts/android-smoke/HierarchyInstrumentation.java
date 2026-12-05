package space.manus.cybervpn.hierarchyprobe;

import android.accessibilityservice.AccessibilityServiceInfo;
import android.app.Activity;
import android.app.Instrumentation;
import android.app.UiAutomation;
import android.graphics.Rect;
import android.os.Bundle;
import android.util.Xml;
import android.view.accessibility.AccessibilityNodeInfo;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.TimeUnit;

import org.xmlpull.v1.XmlSerializer;

/**
 * CI-only accessibility snapshot. No activities, idle waits, files, or logging.
 * The caller must keep the instrumentation result (including XML) in memory.
 * A changing accessibility tree is not an atomic screenshot of the entire UI.
 */
public final class HierarchyInstrumentation extends Instrumentation {
    private static final int MAX_DEPTH = 64; // Root is depth 1.
    private static final int MAX_NODES = 3000;
    private static final int MAX_ATTRIBUTE_CHARS = 2000;
    private static final int MAX_XML_BYTES = 600000;
    // Binder parcels String values as UTF-16, not UTF-8. Bound both encodings.
    private static final int MAX_XML_CHARS = 300000;

    @Override
    public void onCreate(Bundle arguments) {
        super.onCreate(arguments);
        start();
    }

    @Override
    public void onStart() {
        Bundle result = new Bundle();
        int resultCode = Activity.RESULT_CANCELED;
        AccessibilityNodeInfo root = null;
        try {
            UiAutomation automation = getUiAutomation();
            if (automation == null) {
                throw new SnapshotFailure("HIERARCHY_UNAVAILABLE");
            }
            AccessibilityServiceInfo info = automation.getServiceInfo();
            if (info == null) {
                throw new SnapshotFailure("HIERARCHY_UNAVAILABLE");
            }
            info.flags |= AccessibilityServiceInfo.FLAG_REPORT_VIEW_IDS
                    | AccessibilityServiceInfo.FLAG_INCLUDE_NOT_IMPORTANT_VIEWS;
            automation.setServiceInfo(info);

            // Give a newly launched/animated window a short bounded chance to publish
            // a root. This polls only for availability; it never waits for UI idle.
            long until = System.nanoTime() + TimeUnit.SECONDS.toNanos(3);
            do {
                root = automation.getRootInActiveWindow();
                if (root != null) break;
                Thread.sleep(100);
            } while (System.nanoTime() < until);
            if (root == null) {
                throw new SnapshotFailure("HIERARCHY_UNAVAILABLE");
            }
            String hierarchy = serialize(root);
            result.putString("hierarchy", hierarchy);
            resultCode = Activity.RESULT_OK;
        } catch (SnapshotFailure failure) {
            result.putString("error", failure.kind);
        } catch (SecurityException ignored) {
            result.putString("error", "ACCESS_DENIED");
        } catch (Exception ignored) {
            // Never return exception text, node values, URLs, or partial XML.
            result.putString("error", "SNAPSHOT_FAILED");
        } finally {
            release(root);
        }
        finish(resultCode, result);
    }

    private static String serialize(AccessibilityNodeInfo root) throws IOException {
        LimitedOutput output = new LimitedOutput();
        XmlSerializer xml = Xml.newSerializer();
        xml.setOutput(output, "UTF-8");
        xml.startDocument("UTF-8", true);
        xml.startTag("", "hierarchy");
        writeNode(xml, root, 1, new NodeBudget());
        xml.endTag("", "hierarchy");
        xml.endDocument();
        xml.flush();
        String hierarchy = new String(output.bytes.toByteArray(), StandardCharsets.UTF_8);
        if (hierarchy.length() > MAX_XML_CHARS) {
            throw new SnapshotFailure("XML_LIMIT");
        }
        return hierarchy;
    }

    private static void writeNode(XmlSerializer xml, AccessibilityNodeInfo node,
            int depth, NodeBudget budget) throws IOException {
        if (depth > MAX_DEPTH) {
            throw new SnapshotFailure("DEPTH_LIMIT");
        }
        if (budget.nodes >= MAX_NODES) {
            throw new SnapshotFailure("NODE_LIMIT");
        }
        budget.nodes++;

        xml.startTag("", "node");
        attribute(xml, "text", node.getText());
        attribute(xml, "content-desc", node.getContentDescription());
        attribute(xml, "resource-id", node.getViewIdResourceName());
        attribute(xml, "package", node.getPackageName());
        attribute(xml, "class", node.getClassName());
        xml.attribute("", "clickable", Boolean.toString(node.isClickable()));
        xml.attribute("", "enabled", Boolean.toString(node.isEnabled()));
        xml.attribute("", "scrollable", Boolean.toString(node.isScrollable()));
        xml.attribute("", "visible-to-user", Boolean.toString(node.isVisibleToUser()));
        Rect bounds = new Rect();
        node.getBoundsInScreen(bounds);
        // Preserve real screen coordinates, including negative/offscreen bounds.
        xml.attribute("", "bounds", "[" + bounds.left + "," + bounds.top + "]["
                + bounds.right + "," + bounds.bottom + "]");

        int children = node.getChildCount();
        if (children > 0 && depth >= MAX_DEPTH) {
            throw new SnapshotFailure("DEPTH_LIMIT");
        }
        for (int index = 0; index < children; index++) {
            if (budget.nodes >= MAX_NODES) {
                throw new SnapshotFailure("NODE_LIMIT");
            }
            AccessibilityNodeInfo child = node.getChild(index);
            if (child == null) {
                // A disappearing child must not silently become a partial success.
                throw new SnapshotFailure("HIERARCHY_UNAVAILABLE");
            }
            try {
                writeNode(xml, child, depth + 1, budget);
            } finally {
                release(child);
            }
        }
        xml.endTag("", "node");
    }

    private static void attribute(XmlSerializer xml, String name, CharSequence value)
            throws IOException {
        if (value != null && value.length() > MAX_ATTRIBUTE_CHARS) {
            throw new SnapshotFailure("TEXT_LIMIT");
        }
        String text = value == null ? "" : value.toString();
        if (text.length() > MAX_ATTRIBUTE_CHARS) {
            throw new SnapshotFailure("TEXT_LIMIT");
        }
        // Reject invalid XML 1.0 characters rather than replacing UI data.
        for (int index = 0; index < text.length();) {
            int point = Character.codePointAt(text, index);
            if (!(point == 0x9 || point == 0xA || point == 0xD
                    || (point >= 0x20 && point <= 0xD7FF)
                    || (point >= 0xE000 && point <= 0xFFFD)
                    || (point >= 0x10000 && point <= 0x10FFFF))) {
                throw new SnapshotFailure("TEXT_INVALID");
            }
            index += Character.charCount(point);
        }
        xml.attribute("", name, text);
    }

    @SuppressWarnings("deprecation")
    private static void release(AccessibilityNodeInfo node) {
        if (node != null) {
            try {
                node.recycle();
            } catch (RuntimeException ignored) {
                // Recycling is a no-op on newer Android releases; never log data.
            }
        }
    }

    private static final class NodeBudget {
        int nodes;
    }

    private static final class SnapshotFailure extends IOException {
        final String kind;

        SnapshotFailure(String kind) {
            // All callers pass fixed codes, never device or exception strings.
            super(kind);
            this.kind = kind;
        }
    }

    private static final class LimitedOutput extends OutputStream {
        final ByteArrayOutputStream bytes = new ByteArrayOutputStream();

        @Override
        public void write(int value) throws IOException {
            reserve(1);
            bytes.write(value);
        }

        @Override
        public void write(byte[] value, int offset, int length) throws IOException {
            reserve(length);
            bytes.write(value, offset, length);
        }

        private void reserve(int length) throws SnapshotFailure {
            if (length < 0 || length > MAX_XML_BYTES - bytes.size()) {
                throw new SnapshotFailure("XML_LIMIT");
            }
        }
    }
}
